import { readBlobs } from './pbf/blob.ts';
import { parsePrimitiveBlock } from './pbf/primitive.ts';
import { buildGraph } from './graph/extract.ts';
import { loadOrBuild } from './graph/store.ts';
import { Csr } from './graph/csr.ts';
import { TurnTable } from './graph/restrictions.ts';
import { dijkstra } from './route/dijkstra.ts';
import { edgeDijkstra } from './route/edge_dijkstra.ts';
import { samplePairs, compareRestrictions } from './route/validate.ts';
import { ChQuery, roadSearchGraph } from './route/ch.ts';
import { expand } from './graph/expanded.ts';
import { TurnAwareRouter } from './route/ch_turn.ts';
import { loadOrContract } from './route/ch_store.ts';
import { startServer } from './server.ts';
import { buildInstructions, formatDuration, formatInstructions } from './route/instructions.ts';
import { parseLatLon, toDeg } from './util/geo.ts';
import type { LatLon } from './util/geo.ts';

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}

function bar(label: string, value: number, max: number, width = 28): string {
  const filled = max > 0 ? Math.round((value / max) * width) : 0;
  return `  ${label.padEnd(14)} ${'#'.repeat(filled).padEnd(width)} ${fmt(value).padStart(11)}`;
}

async function scan(path: string): Promise<void> {
  let nodes = 0;
  let ways = 0;
  let relations = 0;
  let blobs = 0;
  let taggedNodes = 0;

  const highways = new Map<string, number>();
  let restrictions = 0;

  let minLat = Infinity, maxLat = -Infinity;
  let minLon = Infinity, maxLon = -Infinity;

  const started = performance.now();

  for await (const blob of readBlobs(path)) {
    if (blob.type !== 'OSMData') continue;
    blobs++;

    parsePrimitiveBlock(blob.data, {
      node(_id, lat, lon, tags) {
        nodes++;
        if (tags.size > 0) taggedNodes++;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
      },
      way(_id, _refs, tags) {
        ways++;
        const hw = tags.get('highway');
        if (hw) highways.set(hw, (highways.get(hw) ?? 0) + 1);
      },
      relation(_id, _members, tags) {
        relations++;
        if (tags.get('type') === 'restriction') restrictions++;
      },
    });

    if (blobs % 200 === 0) {
      process.stderr.write(`\r  ${fmt(blobs)} blobs, ${fmt(nodes)} nodes...`);
    }
  }

  const secs = (performance.now() - started) / 1000;
  process.stderr.write('\r'.padEnd(60) + '\r');

  console.log(`\n${path}\n`);
  console.log(`  blobs          ${fmt(blobs)}`);
  console.log(`  nodes          ${fmt(nodes)}  (${fmt(taggedNodes)} tagged)`);
  console.log(`  ways           ${fmt(ways)}`);
  console.log(`  relations      ${fmt(relations)}  (${fmt(restrictions)} turn restrictions)`);
  console.log(`  bbox           ${minLat.toFixed(4)},${minLon.toFixed(4)} .. ${maxLat.toFixed(4)},${maxLon.toFixed(4)}`);
  console.log(`  elapsed        ${secs.toFixed(1)}s  (${fmt(Math.round(nodes / secs))} nodes/s)`);

  const top = [...highways.entries()].sort((a, b) => b[1] - a[1]);
  const total = top.reduce((s, [, c]) => s + c, 0);
  console.log(`\n  highway ways   ${fmt(total)} across ${top.length} types\n`);
  const max = top[0]?.[1] ?? 0;
  for (const [k, v] of top.slice(0, 12)) console.log(bar(k, v, max));
  console.log();
}

async function build(path: string): Promise<void> {
  console.log(`\nBuilding routing graph from ${path}\n`);
  const g = await loadOrBuild(path, buildGraph);
  const s = g.stats;

  const memMB = (
    g.vertexLat.byteLength + g.vertexLon.byteLength + g.vertexOsmId.byteLength +
    g.edgeFrom.byteLength + g.edgeTo.byteLength + g.edgeLength.byteLength +
    g.edgeTime.byteLength + g.edgeWay.byteLength
  ) / 1e6;

  console.log(`\n  routable ways    ${fmt(s.routableWays)}  (${fmt(s.droppedWays)} not drivable)`);
  console.log(`  nodes referenced ${fmt(s.referencedNodes)}`);
  console.log(`  vertices         ${fmt(s.vertices)}  (junctions)`);
  console.log(`  edges            ${fmt(s.edges)}  (directed)`);
  console.log(`  network length   ${fmt(Math.round(s.totalKm))} km`);
  console.log(`  avg degree       ${(s.edges / Math.max(1, s.vertices)).toFixed(2)}`);
  console.log(`  graph memory     ${memMB.toFixed(1)} MB`);
  console.log(`  build time       ${s.seconds.toFixed(1)}s\n`);
}

function hierarchyPath(pbfPath: string, kind: 'road' | 'turn', metric: string): string {
  const base = pbfPath.replace(/\.osm\.pbf$/, '');
  return `${base}.${kind === 'turn' ? 'chturn' : 'ch'}-${metric}`;
}

async function route(path: string, fromArg: string, toArg: string, metric: 'time' | 'distance'): Promise<void> {
  const parse = (s: string, label: string): LatLon => {
    const point = parseLatLon(s);
    if (!point) throw new Error(`bad ${label} coordinate "${s}" (expected "lat,lon")`);
    return point;
  };

  const from = parse(fromArg, 'from');
  const to = parse(toArg, 'to');

  console.log(`\nLoading graph from ${path}...`);
  const g = await loadOrBuild(path, buildGraph);
  const t0 = performance.now();
  const csr = new Csr(g);
  console.log(`  indexed          ${(performance.now() - t0).toFixed(0)}ms\n`);

  const start = csr.snap(from);
  const end = csr.snap(to);
  if (!start || !end) {
    console.error(`${start ? toArg : fromArg} is not on this map`);
    process.exitCode = 1;
    return;
  }
  const src = start.vertex;
  const dst = end.vertex;

  console.log(`  from   ${from}  -> vertex ${fmt(src)} (snapped ${start.metres.toFixed(0)}m)`);
  console.log(`  to     ${to}  -> vertex ${fmt(dst)} (snapped ${end.metres.toFixed(0)}m)\n`);

  const t1 = performance.now();
  const turns = new TurnTable(csr, g.restrictions);
  const ts = turns.stats;
  console.log(`  turn table       ${fmt(ts.applied)}/${fmt(ts.total)} restrictions applied, ` +
              `${fmt(ts.uTurnsBanned)} u-turns banned, ${fmt(ts.bannedPairs)} banned pairs ` +
              `(${(performance.now() - t1).toFixed(0)}ms)`);
  if (ts.unresolved) {
    console.log(`                   ${fmt(ts.unresolved)} unresolved (road not in the graph, or the rule is unclear)`);
  }
  if (g.stats.viaWayRestrictions) {
    console.log(`                   ${fmt(g.stats.viaWayRestrictions)} via-way restrictions unsupported, not enforced`);
  }
  console.log();

  const ex = expand(csr, turns, metric);
  const contracted = await loadOrContract(hierarchyPath(path, 'turn', metric), ex);
  const router = new TurnAwareRouter(csr, turns, ex, contracted, metric);
  console.log();

  const r = router.route(src, dst);
  if (!r) { console.error('  no route found (disconnected)\n'); process.exitCode = 1; return; }

  let metres = 0;
  let seconds = 0;
  for (const e of r.edges) { metres += csr.length[e]; seconds += csr.time[e]; }

  console.log(`  optimising for   ${metric}`);
  console.log(`  distance         ${(metres / 1000).toFixed(1)} km`);
  console.log(`  travel time      ${formatDuration(seconds)}`);
  console.log(`  road segments    ${fmt(r.edges.length)}`);
  console.log(`  settled          ${fmt(r.settled)} turn-graph vertices ` +
              `(${(100 * r.settled / ex.vertexCount).toFixed(3)}% of graph)`);
  console.log(`  query time       ${r.millis.toFixed(2)}ms`);

  const oracle = edgeDijkstra(csr, src, dst, metric, turns);
  if (oracle) {
    const diff = Math.abs(r.cost - oracle.cost);
    const ok = diff <= 1e-6 * Math.max(1, oracle.cost);
    console.log(`  vs Dijkstra      ${ok ? 'exact match' : `MISMATCH (${diff.toExponential(2)})`}` +
                `, ${oracle.millis.toFixed(0)}ms (${(oracle.millis / Math.max(1e-9, r.millis)).toFixed(0)}x slower)`);
  }
  const free = edgeDijkstra(csr, src, dst, metric, null);
  if (free) {
    const delta = r.cost - free.cost;
    const pct = free.cost > 0 ? (100 * delta / free.cost) : 0;
    console.log(`  cost of turn rules +${(delta / (metric === 'time' ? 60 : 1000)).toFixed(1)}` +
                `${metric === 'time' ? ' min' : ' km'} (+${pct.toFixed(2)}%)`);
  }
  console.log();

  const steps = formatInstructions(buildInstructions(csr, r.edges));
  console.log(`  directions (${fmt(steps.length)} steps):`);
  const show = 14;
  if (steps.length <= show) {
    for (const s of steps) console.log(`    ${s}`);
  } else {
    for (const s of steps.slice(0, show / 2)) console.log(`    ${s}`);
    console.log(`    ... ${fmt(steps.length - show)} more ...`);
    for (const s of steps.slice(-show / 2)) console.log(`    ${s}`);
  }
  console.log();
}

async function bench(path: string, count: number, minKm: number, maxKm: number): Promise<void> {
  console.log(`\nLoading graph from ${path}...`);
  const g = await loadOrBuild(path, buildGraph);
  const csr = new Csr(g);
  const turns = new TurnTable(csr, g.restrictions);

  console.log(`  ${fmt(turns.stats.applied)} restrictions applied, ${fmt(turns.stats.bannedPairs)} banned pairs`);
  console.log(`\nSampling ${fmt(count)} pairs between ${minKm} and ${maxKm} km apart...\n`);

  const pairs = samplePairs(csr, count, minKm, maxKm);
  if (pairs.length === 0) { console.error('  no pairs found in that distance band\n'); process.exitCode = 1; return; }

  const r = compareRestrictions(csr, turns, pairs);

  console.log(`  pairs sampled    ${fmt(r.pairs)}`);
  console.log(`  routed           ${fmt(r.routed)}  (${fmt(r.unreachable)} unreachable)`);
  console.log(`  routes changed   ${fmt(r.changed)}  (${(100 * r.changed / Math.max(1, r.routed)).toFixed(1)}% of routed)`);
  if (r.changed > 0) {
    console.log(`  mean detour      +${r.meanDeltaPct.toFixed(2)}%`);
    console.log(`  worst detour     +${r.maxDeltaPct.toFixed(2)}%`);
  }
  console.log(`  avg query        ${(r.restrictedMs / Math.max(1, r.routed)).toFixed(0)}ms restricted, ` +
              `${(r.freeMs / Math.max(1, r.routed)).toFixed(0)}ms unrestricted\n`);
}

async function ch(path: string, count: number): Promise<void> {
  console.log(`\nLoading graph from ${path}...`);
  const g = await loadOrBuild(path, buildGraph);
  const csr = new Csr(g);
  console.log(`  ${fmt(csr.vertexCount)} vertices, ${fmt(csr.edgeCount)} edges\n`);

  console.log('Contracting...');
  const sg = roadSearchGraph(csr, 'time');
  const contracted = await loadOrContract(hierarchyPath(path, 'road', 'time'), sg);
  const cs = contracted.stats;
  console.log(`  shortcuts        ${fmt(cs.shortcuts)}  (+${(100 * cs.shortcuts / cs.originalEdges).toFixed(1)}% edges)`);
  console.log(`  max degree       ${fmt(cs.maxDegree)}`);
  console.log(`  preprocess time  ${cs.seconds.toFixed(1)}s`);
  console.log(`  memory           ${(contracted.bytes / 1e6).toFixed(0)} MB\n`);

  const pairs = samplePairs(csr, count, 20, 600);
  console.log(`Validating ${fmt(pairs.length)} random long-distance queries...\n`);

  let mismatches = 0;
  let chMs = 0;
  let djMs = 0;
  let chSettled = 0;
  let djSettled = 0;
  let compared = 0;
  let worstAbs = 0;

  const engine = new ChQuery(contracted);

  for (const p of pairs) {
    const fast = engine.run(p.source, p.target);
    const slow = dijkstra(csr, p.source, p.target, 'time');

    if (!fast || !slow) {
      if (Boolean(fast) !== Boolean(slow)) mismatches++;
      continue;
    }
    compared++;
    chMs += fast.millis; djMs += slow.millis;
    chSettled += fast.settled; djSettled += slow.settled;

    // Adding costs in a different order can affect rounding.
    const diff = Math.abs(fast.cost - slow.cost);
    if (diff > worstAbs) worstAbs = diff;
    if (diff > 1e-6 * Math.max(1, slow.cost)) mismatches++;
  }

  console.log(`  queries compared ${fmt(compared)}`);
  console.log(`  cost mismatches  ${fmt(mismatches)} ${mismatches > 0 ? '<-- BUG' : compared > 0 ? '(exact match)' : ''}`);
  console.log(`  worst abs diff   ${worstAbs.toExponential(2)} s`);
  console.log(`  settled  CH      ${fmt(Math.round(chSettled / Math.max(1, compared)))} vertices/query`);
  console.log(`  settled  Dijkstra${fmt(Math.round(djSettled / Math.max(1, compared)))} vertices/query`);
  console.log(`  avg time CH      ${(chMs / Math.max(1, compared)).toFixed(2)}ms`);
  console.log(`  avg time Dijkstra${(djMs / Math.max(1, compared)).toFixed(1)}ms`);
  console.log(`  speedup          ${(djMs / Math.max(1e-9, chMs)).toFixed(0)}x\n`);

  if (compared === 0) console.error('  no routes were compared, so this checked nothing\n');
  if (compared === 0 || mismatches > 0) process.exitCode = 1;
}

async function chturn(path: string, count: number): Promise<void> {
  console.log(`\nLoading graph from ${path}...`);
  const g = await loadOrBuild(path, buildGraph);
  const csr = new Csr(g);
  const turns = new TurnTable(csr, g.restrictions);
  console.log(`  ${fmt(csr.vertexCount)} junctions, ${fmt(csr.edgeCount)} road edges`);
  console.log(`  ${fmt(turns.stats.applied)} restrictions, ${fmt(turns.stats.bannedPairs)} banned pairs\n`);

  console.log('Expanding to the turn graph...');
  const ex = expand(csr, turns, 'time');
  console.log(`  vertices         ${fmt(ex.vertexCount)}  (was ${fmt(csr.vertexCount)})`);
  console.log(`  turns            ${fmt(ex.turnCount)}  (${fmt(ex.bannedTurns)} removed as illegal)`);
  console.log(`  expand time      ${ex.seconds.toFixed(1)}s\n`);

  console.log('Contracting the turn graph...');
  const contracted = await loadOrContract(hierarchyPath(path, 'turn', 'time'), ex);
  const cs = contracted.stats;
  console.log(`  shortcuts        ${fmt(cs.shortcuts)}  (+${(100 * cs.shortcuts / cs.originalEdges).toFixed(1)}%)`);
  console.log(`  max degree       ${fmt(cs.maxDegree)}`);
  console.log(`  preprocess time  ${cs.seconds.toFixed(1)}s`);
  console.log(`  memory           ${(contracted.bytes / 1e6).toFixed(0)} MB\n`);

  const router = new TurnAwareRouter(csr, turns, ex, contracted, 'time');

  const pairs = samplePairs(csr, count, 2, 30);
  console.log(`Validating ${fmt(pairs.length)} queries against turn-aware Dijkstra...\n`);

  let mismatches = 0;
  let compared = 0;
  let fastMs = 0;
  let slowMs = 0;
  let fastSettled = 0;
  let slowSettled = 0;
  let worst = 0;

  for (const p of pairs) {
    const fast = router.route(p.source, p.target);
    const slow = edgeDijkstra(csr, p.source, p.target, 'time', turns);

    if (!fast || !slow) { if (Boolean(fast) !== Boolean(slow)) mismatches++; continue; }
    compared++;
    fastMs += fast.millis; slowMs += slow.millis;
    fastSettled += fast.settled; slowSettled += slow.settled;

    const diff = Math.abs(fast.cost - slow.cost);
    if (diff > worst) worst = diff;
    if (diff > 1e-6 * Math.max(1, slow.cost)) mismatches++;
  }

  console.log(`  queries compared ${fmt(compared)}`);
  console.log(`  cost mismatches  ${fmt(mismatches)} ${mismatches > 0 ? '<-- BUG' : compared > 0 ? '(exact match)' : ''}`);
  console.log(`  worst abs diff   ${worst.toExponential(2)} s`);
  console.log(`  settled  CH      ${fmt(Math.round(fastSettled / Math.max(1, compared)))} /query`);
  console.log(`  settled  Dijkstra${fmt(Math.round(slowSettled / Math.max(1, compared)))} /query`);
  console.log(`  avg time CH      ${(fastMs / Math.max(1, compared)).toFixed(2)}ms`);
  console.log(`  avg time Dijkstra${(slowMs / Math.max(1, compared)).toFixed(1)}ms`);
  console.log(`  speedup          ${(slowMs / Math.max(1e-9, fastMs)).toFixed(0)}x\n`);

  if (compared === 0) console.error('  no routes were compared, so this checked nothing\n');
  if (compared === 0 || mismatches > 0) process.exitCode = 1;
}

function positive(arg: string | undefined, fallback: number, zeroAllowed = false): number {
  const n = Number(arg ?? fallback);
  if (n === 0 && zeroAllowed) return 0;
  if (!(n > 0 && n < Infinity)) throw new Error(`expected a number above 0, not "${arg}"`);
  return n;
}

const USAGE = `usage:
  node src/cli.ts scan  <file.osm.pbf>                     inventory an extract
  node src/cli.ts build <file.osm.pbf>                     build the routing graph
  node src/cli.ts route <file.osm.pbf> <lat,lon> <lat,lon> [--distance]
  node src/cli.ts bench <file.osm.pbf> [count] [minKm] [maxKm]
  node src/cli.ts ch      <file.osm.pbf> [count]           contract + validate
  node src/cli.ts chturn  <file.osm.pbf> [count]           turn-aware CH + validate
  node src/cli.ts serve   <file.osm.pbf> [port]            map viewer on localhost`;

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);

  if ((cmd === 'scan' || cmd === 'build') && !args[0]) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  switch (cmd) {
    case 'scan': await scan(args[0]); break;
    case 'build': await build(args[0]); break;
    case 'route': {
      if (!args[1] || !args[2]) { console.error(USAGE); process.exitCode = 1; return; }
      const metric = args.includes('--distance') ? 'distance' : 'time';
      await route(args[0], args[1], args[2], metric);
      break;
    }
    case 'bench': {
      if (!args[0]) { console.error(USAGE); process.exitCode = 1; return; }
      await bench(args[0], positive(args[1], 200), positive(args[2], 1, true), positive(args[3], 8));
      break;
    }
    case 'ch': {
      if (!args[0]) { console.error(USAGE); process.exitCode = 1; return; }
      await ch(args[0], positive(args[1], 200));
      break;
    }
    case 'chturn': {
      if (!args[0]) { console.error(USAGE); process.exitCode = 1; return; }
      await chturn(args[0], positive(args[1], 200));
      break;
    }
    case 'serve': {
      if (!args[0]) { console.error(USAGE); process.exitCode = 1; return; }
      await startServer(args[0], Number(args[1] ?? 8787));
      break;
    }
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
