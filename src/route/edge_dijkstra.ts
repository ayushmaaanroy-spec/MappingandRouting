import type { Csr } from '../graph/csr.ts';
import type { TurnTable } from '../graph/restrictions.ts';
import { Heap } from './heap.ts';
import type { Metric, RouteResult } from './dijkstra.ts';

export function edgeDijkstra(
  csr: Csr,
  source: number,
  target: number,
  metric: Metric = 'time',
  turns: TurnTable | null = null,
): RouteResult | null {
  const e = csr.edgeCount;
  const weights = metric === 'time' ? csr.time : csr.length;

  const started = performance.now();

  if (source === target) {
    return { cost: 0, path: Uint32Array.of(source), edges: new Uint32Array(0), settled: 0, millis: 0 };
  }

  const dist = new Float64Array(e).fill(Infinity);
  const prev = new Int32Array(e).fill(-1);
  const done = new Uint8Array(e);

  const heap = new Heap(1 << 16);

  // No turn to check at the start.
  for (let i = csr.offset[source]; i < csr.offset[source + 1]; i++) {
    dist[i] = weights[i];
    heap.push(dist[i], i);
  }

  let settled = 0;
  let finalEdge = -1;

  while (heap.size > 0) {
    const cur = heap.pop();
    const d = heap.poppedCost;

    if (done[cur]) continue;
    done[cur] = 1;
    settled++;

    const head = csr.target[cur];
    if (head === target) { finalEdge = cur; break; }

    for (let next = csr.offset[head]; next < csr.offset[head + 1]; next++) {
      if (done[next]) continue;
      if (turns !== null && turns.isBanned(cur, next)) continue;

      const nd = d + weights[next];
      if (nd < dist[next]) {
        dist[next] = nd;
        prev[next] = cur;
        heap.push(nd, next);
      }
    }
  }

  if (finalEdge === -1) return null;

  const revEdges: number[] = [];
  for (let cur = finalEdge; cur !== -1; cur = prev[cur]) revEdges.push(cur);
  revEdges.reverse();

  const path = new Uint32Array(revEdges.length + 1);
  path[0] = source;
  for (let i = 0; i < revEdges.length; i++) path[i + 1] = csr.target[revEdges[i]];

  return {
    cost: dist[finalEdge],
    path,
    edges: Uint32Array.from(revEdges),
    settled,
    millis: performance.now() - started,
  };
}
