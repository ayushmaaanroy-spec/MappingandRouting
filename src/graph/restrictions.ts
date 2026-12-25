import type { Csr } from './csr.ts';
import type { RawRestriction } from './extract.ts';
import { IdMap } from '../util/idmap.ts';

// Each edge ID must fit in 23 bits.
const EDGE_BITS = 23;
const EDGE_LIMIT = 1 << EDGE_BITS;

export interface RestrictionStats {
  total: number;
  applied: number;
  unresolved: number;
  bannedPairs: number;
  uTurnsBanned: number;
}

export class TurnTable {
  private banned: IdMap;
  inOffset: Uint32Array;
  inEdge: Uint32Array;
  stats: RestrictionStats;

  constructor(csr: Csr, raw: RawRestriction[], banUTurns = true) {
    if (csr.edgeCount >= EDGE_LIMIT) {
      throw new Error(`edge count ${csr.edgeCount} exceeds packing limit ${EDGE_LIMIT}`);
    }

    const v = csr.vertexCount;
    const e = csr.edgeCount;
    const inOffset = new Uint32Array(v + 1);
    for (let i = 0; i < e; i++) inOffset[csr.target[i] + 1]++;
    for (let i = 0; i < v; i++) inOffset[i + 1] += inOffset[i];

    const cursor = inOffset.slice(0, v);
    const inEdge = new Uint32Array(e);
    for (let i = 0; i < e; i++) inEdge[cursor[csr.target[i]]++] = i;

    this.inOffset = inOffset;
    this.inEdge = inEdge;

    const vertexOf = new IdMap(Math.max(1024, v * 2));
    for (let i = 0; i < v; i++) vertexOf.set(csr.osmId[i], i);

    const sourceOf = csr.source;
    const banned = new IdMap(1 << 16);
    let applied = 0;
    let unresolved = 0;
    let uTurnsBanned = 0;

    const ban = (inE: number, outE: number) => {
      // IdMap reserves zero for empty slots.
      banned.set(inE * EDGE_LIMIT + outE + 1, 1);
    };

    for (const r of raw) {
      const via = vertexOf.get(r.viaNode);
      if (via === -1) { unresolved++; continue; }

      const ins: number[] = [];
      for (let i = inOffset[via]; i < inOffset[via + 1]; i++) {
        const edge = inEdge[i];
        if (csr.way[edge] === r.fromWay) ins.push(edge);
      }

      const outsAll: number[] = [];
      const outsTo: number[] = [];
      for (let i = csr.offset[via]; i < csr.offset[via + 1]; i++) {
        outsAll.push(i);
        if (csr.way[i] === r.toWay) outsTo.push(i);
      }

      if (ins.length === 0 || outsTo.length === 0) { unresolved++; continue; }

      const isOnly = r.kind.startsWith('only_');

      for (const inE of ins) {
        if (isOnly) {
          for (const outE of outsAll) {
            if (outsTo.includes(outE)) continue;
            ban(inE, outE);
          }
        } else {
          for (const outE of outsTo) ban(inE, outE);
        }
      }
      applied++;
    }

    if (banUTurns) {
      for (let inE = 0; inE < e; inE++) {
        const head = csr.target[inE];
        const tail = sourceOf[inE];
        const outStart = csr.offset[head];
        const outEnd = csr.offset[head + 1];
        if (outEnd - outStart <= 1) continue; // Allow U-turns at dead ends.

        for (let outE = outStart; outE < outEnd; outE++) {
          if (csr.target[outE] === tail && csr.way[outE] === csr.way[inE]) {
            ban(inE, outE);
            uTurnsBanned++;
          }
        }
      }
    }

    this.banned = banned;
    this.stats = {
      total: raw.length,
      applied,
      unresolved,
      bannedPairs: banned.size,
      uTurnsBanned,
    };
  }

  isBanned(inEdge: number, outEdge: number): boolean {
    return this.banned.get(inEdge * EDGE_LIMIT + outEdge + 1) !== -1;
  }

  get bytes(): number {
    return this.banned.bytes + this.inOffset.byteLength + this.inEdge.byteLength;
  }
}
