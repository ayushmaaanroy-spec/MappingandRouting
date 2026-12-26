import { stat } from 'node:fs/promises';
import type { RoadGraph, RawRestriction, ExtractStats } from './extract.ts';
import { readCache, trySave, writeCache } from '../util/cache.ts';

const MAGIC = 'ATLASG09';

export interface Source { size: number; mtimeMs: number }

interface Info {
  source: Source;
  restrictions: number;
  kinds: string[];
  names: string[];
  junctionExit: [number, string][];
  rampExit: [number, string][];
  stats: ExtractStats;
}

export async function saveGraph(path: string, g: RoadGraph, source: Source): Promise<number> {
  const kinds: string[] = [];
  const kindIndex = new Map<string, number>();
  const restKind = new Uint8Array(g.restrictions.length);
  const restFrom = new Float64Array(g.restrictions.length);
  const restVia = new Float64Array(g.restrictions.length);
  const restTo = new Float64Array(g.restrictions.length);

  g.restrictions.forEach((r, i) => {
    let k = kindIndex.get(r.kind);
    if (k === undefined) {
      k = kinds.length;
      kinds.push(r.kind);
      kindIndex.set(r.kind, k);
    }
    restKind[i] = k;
    restFrom[i] = r.fromWay;
    restVia[i] = r.viaNode;
    restTo[i] = r.toWay;
  });

  const info: Info = {
    source, restrictions: g.restrictions.length, kinds, names: g.names,
    junctionExit: [...g.junctionExit], rampExit: [...g.rampExit], stats: g.stats,
  };
  return writeCache(path, MAGIC, info, [
    ['vertexLat', g.vertexLat], ['vertexLon', g.vertexLon], ['vertexOsmId', g.vertexOsmId],
    ['blocked', g.blocked],
    ['edgeFrom', g.edgeFrom], ['edgeTo', g.edgeTo], ['edgeLength', g.edgeLength],
    ['edgeTime', g.edgeTime], ['edgeWay', g.edgeWay],
    ['edgeName', g.edgeName], ['edgeFlags', g.edgeFlags],
    ['edgeGeomStart', g.edgeGeomStart], ['edgeGeomCount', g.edgeGeomCount],
    ['geomLat', g.geomLat], ['geomLon', g.geomLon],
    ['restFrom', restFrom], ['restVia', restVia], ['restTo', restTo], ['restKind', restKind],
  ]);
}

export async function loadGraph(path: string, source: Source): Promise<RoadGraph> {
  const { info, read } = await readCache<Info>(path, MAGIC);
  if (info.source.size !== source.size || info.source.mtimeMs !== source.mtimeMs) {
    throw new Error(`${path} was built from a different map`);
  }

  const restFrom = read('restFrom', Float64Array);
  const restVia = read('restVia', Float64Array);
  const restTo = read('restTo', Float64Array);
  const restKind = read('restKind', Uint8Array);

  const restrictions: RawRestriction[] = [];
  for (let i = 0; i < info.restrictions; i++) {
    restrictions.push({
      fromWay: restFrom[i],
      viaNode: restVia[i],
      toWay: restTo[i],
      kind: info.kinds[restKind[i]],
    });
  }

  return {
    vertexLat: read('vertexLat', Int32Array),
    vertexLon: read('vertexLon', Int32Array),
    vertexOsmId: read('vertexOsmId', Float64Array),
    blocked: read('blocked', Uint32Array),
    edgeFrom: read('edgeFrom', Uint32Array),
    edgeTo: read('edgeTo', Uint32Array),
    edgeLength: read('edgeLength', Float32Array),
    edgeTime: read('edgeTime', Float32Array),
    edgeWay: read('edgeWay', Float64Array),
    edgeName: read('edgeName', Uint32Array),
    edgeFlags: read('edgeFlags', Uint8Array),
    edgeGeomStart: read('edgeGeomStart', Uint32Array),
    edgeGeomCount: read('edgeGeomCount', Uint32Array),
    geomLat: read('geomLat', Int32Array),
    geomLon: read('geomLon', Int32Array),
    names: info.names,
    restrictions,
    junctionExit: new Map(info.junctionExit),
    rampExit: new Map(info.rampExit),
    stats: info.stats,
  };
}

export async function loadOrBuild(
  pbfPath: string,
  build: (p: string, log?: boolean) => Promise<RoadGraph>,
  log = true,
): Promise<RoadGraph> {
  const cachePath = pbfPath.replace(/\.osm\.pbf$/, '') + '.graph';
  const { size, mtimeMs } = await stat(pbfPath);
  const source = { size, mtimeMs };

  try {
    const t0 = performance.now();
    const g = await loadGraph(cachePath, source);
    if (log) process.stderr.write(`  loaded cached graph  ${(performance.now() - t0).toFixed(0)}ms\n`);
    return g;
  } catch {
    // Rebuild if the cache cannot be used.
  }

  const g = await build(pbfPath, log);
  await trySave('graph', cachePath, log, () => saveGraph(cachePath, g, source));
  return g;
}
