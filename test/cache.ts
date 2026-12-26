import { mkdir, mkdtemp, readFile, readdir, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph } from '../src/graph/extract.ts';
import { loadOrBuild } from '../src/graph/store.ts';
import { Csr } from '../src/graph/csr.ts';
import { TurnTable } from '../src/graph/restrictions.ts';
import { expand } from '../src/graph/expanded.ts';
import { loadOrContract } from '../src/route/ch_store.ts';
import { TurnAwareRouter } from '../src/route/ch_turn.ts';
import { encodeOsm } from './osm_writer.ts';
import type { OsmData } from './osm_writer.ts';
import { writeCache } from '../src/util/cache.ts';
import { check, finish } from './check.ts';

// Two ways to get from 1 to 4. The one through 2 is shorter.
function map(maxspeed: string, name = 'Old Road'): OsmData {
  const at = (id: number, lat: number, lon: number) => ({ id, lat, lon, tags: {} });
  const road = (id: number, refs: number[], tags = {}) => ({ id, refs, tags: { highway: 'residential', name, ...tags } });
  return {
    nodes: [at(1, 42.300, -83.040), at(2, 42.301, -83.038), at(3, 42.297, -83.038), at(4, 42.300, -83.036)],
    ways: [road(11, [1, 2, 4], { maxspeed }), road(12, [1, 3, 4])],
    relations: [],
  };
}

const dir = await mkdtemp(join(tmpdir(), 'cache-'));
const pbf = join(dir, 'town.osm.pbf');

const graph = () => loadOrBuild(pbf, buildGraph, false);

async function seconds(): Promise<number | undefined> {
  const g = await graph();
  const csr = new Csr(g);
  const turns = new TurnTable(csr, g.restrictions);
  const turnGraph = expand(csr, turns);
  const ch = await loadOrContract(join(dir, 'town.chturn-time'), turnGraph, false);
  const router = new TurnAwareRouter(csr, turns, turnGraph, ch);
  const cost = router.route(csr.osmId.indexOf(1), csr.osmId.indexOf(4))?.cost;
  return cost && Math.round(cost);
}

try {
  console.log('\nSaved files\n');

  await writeFile(pbf, encodeOsm(map('50')));
  check('first run', await seconds(), 29);
  check('second run', await seconds(), 29);

  // Same junctions and roads, so only the travel times differ.
  await writeFile(pbf, encodeOsm(map('5')));
  check('new speed limit', await seconds(), 89);

  await writeFile(pbf, encodeOsm(map('50', 'New Road')));
  await utimes(pbf, new Date('2020-01-01'), new Date('2020-01-01'));
  check('replaced by a file with an older date', (await graph()).names.includes('New Road'), true);
  await seconds();

  for (const file of ['town.graph', 'town.chturn-time']) {
    const path = join(dir, file);
    const whole = await readFile(path);
    let wrong = 0;
    for (let i = 0; i < 25; i++) {
      await writeFile(path, whole);
      await truncate(path, Math.floor(whole.length * i / 25));
      if (await seconds() !== 29) wrong++;
    }
    check(`${file} cut short`, wrong, 0);
  }

  const exits = map('50');
  exits.nodes[1].tags = { highway: 'motorway_junction', ref: '75B-C' };
  exits.ways[1].tags = { highway: 'motorway_link', 'junction:ref': '75B' };
  await writeFile(pbf, encodeOsm(exits));
  await graph();
  const saved = await loadOrBuild(pbf, async () => { throw new Error('the saved file was not used'); }, false);
  check('exit numbers', [[...saved.junctionExit], [...saved.rampExit]], [[[2, '75B-C']], [[12, '75B']]]);
  await writeFile(pbf, encodeOsm(map('50')));

  // No process has an ID this high.
  await writeFile(join(dir, 'town.graph.999999999.tmp'), 'half a file');
  await writeFile(join(dir, `town.graph.${process.ppid}.tmp`), 'another program is still writing this');
  await mkdir(join(dir, 'town.graph.999999998.tmp')); // This one can't be deleted, because it's a folder.
  await writeCache(join(dir, 'town.graph'), 'TEST', {}, []);
  check('leftovers of a stopped save are removed',
    (await readdir(dir)).filter(f => f.endsWith('.tmp')).sort(),
    ['town.graph.999999998.tmp', `town.graph.${process.ppid}.tmp`].sort());

  // A folder in the way makes the save fail.
  await rm(join(dir, 'town.graph'));
  await mkdir(join(dir, 'town.graph'));
  check('still works when it cannot save', await seconds(), 29);
} finally {
  await rm(dir, { recursive: true, force: true });
}

finish();
