import type { Csr } from './csr.ts';
import type { TurnTable } from './restrictions.ts';
import type { SearchGraph } from '../route/ch.ts';
import type { Metric } from '../route/dijkstra.ts';

export interface ExpandedGraph extends SearchGraph {
  roadEdgeOf: Uint32Array;
  turnCount: number;
  bannedTurns: number;
  seconds: number;
}

export function expand(csr: Csr, turns: TurnTable | null, metric: Metric = 'time'): ExpandedGraph {
  const started = performance.now();
  const n = csr.edgeCount; // Each road edge becomes a vertex.
  const w = metric === 'time' ? csr.time : csr.length;

  const offset = new Uint32Array(n + 1);
  let banned = 0;

  for (let e = 0; e < n; e++) {
    const head = csr.target[e];
    let count = 0;
    for (let f = csr.offset[head]; f < csr.offset[head + 1]; f++) {
      if (turns !== null && turns.isBanned(e, f)) { banned++; continue; }
      count++;
    }
    offset[e + 1] = count;
  }
  for (let i = 0; i < n; i++) offset[i + 1] += offset[i];

  const m = offset[n];
  const target = new Uint32Array(m);
  const weight = new Float32Array(m);

  // Each turn includes the cost of the next road.
  let p = 0;
  for (let e = 0; e < n; e++) {
    const head = csr.target[e];
    for (let f = csr.offset[head]; f < csr.offset[head + 1]; f++) {
      if (turns !== null && turns.isBanned(e, f)) continue;
      target[p] = f;
      weight[p] = w[f];
      p++;
    }
  }

  return {
    vertexCount: n,
    offset,
    target,
    weight,
    roadEdgeOf: target,
    turnCount: m,
    bannedTurns: banned,
    seconds: (performance.now() - started) / 1000,
  };
}

export function departures(csr: Csr, vertex: number, metric: Metric = 'time'): {
  nodes: Uint32Array; costs: Float64Array;
} {
  const w = metric === 'time' ? csr.time : csr.length;
  const start = csr.offset[vertex];
  const end = csr.offset[vertex + 1];
  const nodes = new Uint32Array(end - start);
  const costs = new Float64Array(end - start);
  for (let i = start; i < end; i++) {
    nodes[i - start] = i;
    costs[i - start] = w[i];
  }
  return { nodes, costs };
}

export function arrivals(turns: TurnTable, vertex: number): {
  nodes: Uint32Array; costs: Float64Array;
} {
  const start = turns.inOffset[vertex];
  const end = turns.inOffset[vertex + 1];
  const nodes = new Uint32Array(end - start);
  const costs = new Float64Array(end - start);
  for (let i = start; i < end; i++) nodes[i - start] = turns.inEdge[i];
  return { nodes, costs };
}
