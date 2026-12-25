import { createHash } from 'node:crypto';
import { ContractedGraph, preprocess } from './ch.ts';
import type { ChStats, SearchGraph } from './ch.ts';
import { readCache, trySave, writeCache } from '../util/cache.ts';

const MAGIC = 'ATLASCH2';

interface Info {
  vertexCount: number;
  stats: ChStats;
  graph: string;
}

// Two maps can have the same number of roads, so compare the contents.
function fingerprint(g: SearchGraph): string {
  return createHash('sha1').update(g.offset).update(g.target).update(g.weight).digest('hex');
}

export async function saveCh(path: string, ch: ContractedGraph, graph: SearchGraph): Promise<number> {
  const info: Info = { vertexCount: ch.vertexCount, stats: ch.stats, graph: fingerprint(graph) };
  return writeCache(path, MAGIC, info, [
    ['rank', ch.rank],
    ['eSource', ch.eSource], ['eTarget', ch.eTarget], ['eWeight', ch.eWeight],
    ['eChildA', ch.eChildA], ['eChildB', ch.eChildB], ['eOrig', ch.eOrig],
    ['upOffset', ch.upOffset], ['upEdge', ch.upEdge],
    ['downOffset', ch.downOffset], ['downEdge', ch.downEdge],
  ]);
}

export async function loadCh(path: string, graph: SearchGraph): Promise<ContractedGraph> {
  const { info, read } = await readCache<Info>(path, MAGIC);
  if (info.graph !== fingerprint(graph)) throw new Error(`${path} was built for a different graph`);

  return new ContractedGraph({
    rank: read('rank', Int32Array),
    eSource: read('eSource', Uint32Array),
    eTarget: read('eTarget', Uint32Array),
    eWeight: read('eWeight', Float64Array),
    eChildA: read('eChildA', Int32Array),
    eChildB: read('eChildB', Int32Array),
    eOrig: read('eOrig', Int32Array),
    upOffset: read('upOffset', Uint32Array),
    upEdge: read('upEdge', Uint32Array),
    downOffset: read('downOffset', Uint32Array),
    downEdge: read('downEdge', Uint32Array),
    vertexCount: info.vertexCount,
    stats: info.stats,
  });
}

export async function loadOrContract(path: string, graph: SearchGraph, log = true): Promise<ContractedGraph> {
  try {
    const t0 = performance.now();
    const ch = await loadCh(path, graph);
    if (log) process.stderr.write(`  loaded cached hierarchy  ${(performance.now() - t0).toFixed(0)}ms\n`);
    return ch;
  } catch {
    // Rebuild if the cache cannot be used.
  }

  const ch = preprocess(graph, { log });
  await trySave('hierarchy', path, log, () => saveCh(path, ch, graph));
  return ch;
}
