import type { Csr } from '../graph/csr.ts';
import { Heap } from './heap.ts';

export interface RouteResult {
  cost: number;
  path: Uint32Array;
  edges: Uint32Array;
  settled: number;
  millis: number;
}

export type Metric = 'time' | 'distance';

export function dijkstra(csr: Csr, source: number, target: number, metric: Metric = 'time'): RouteResult | null {
  const n = csr.vertexCount;
  const weights = metric === 'time' ? csr.time : csr.length;

  const dist = new Float64Array(n).fill(Infinity);
  const prevVertex = new Int32Array(n).fill(-1);
  const prevEdge = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);

  const heap = new Heap(1 << 16);
  const started = performance.now();

  dist[source] = 0;
  heap.push(0, source);
  let settled = 0;

  while (heap.size > 0) {
    const u = heap.pop();
    const d = heap.poppedCost;

    if (done[u]) continue;
    done[u] = 1;
    settled++;

    if (u === target) break;

    for (let e = csr.offset[u]; e < csr.offset[u + 1]; e++) {
      const v = csr.target[e];
      if (done[v]) continue;
      const nd = d + weights[e];
      if (nd < dist[v]) {
        dist[v] = nd;
        prevVertex[v] = u;
        prevEdge[v] = e;
        heap.push(nd, v);
      }
    }
  }

  if (!done[target]) return null;

  const revPath: number[] = [];
  const revEdges: number[] = [];
  for (let v = target; v !== -1; v = prevVertex[v]) {
    revPath.push(v);
    if (prevEdge[v] !== -1) revEdges.push(prevEdge[v]);
    if (v === source) break;
  }
  revPath.reverse();
  revEdges.reverse();

  return {
    cost: dist[target],
    path: Uint32Array.from(revPath),
    edges: Uint32Array.from(revEdges),
    settled,
    millis: performance.now() - started,
  };
}
