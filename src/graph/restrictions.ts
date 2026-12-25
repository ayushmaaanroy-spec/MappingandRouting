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

// The two halves of a loop join the same junctions, so compare the shape as well.
export function isUTurn(csr: Csr, inE: number, outE: number): boolean {
  return csr.target[outE] === csr.source[inE] && csr.way[outE] === csr.way[inE] &&
         csr.geomStart[outE] === csr.geomStart[inE] && csr.geomCount[outE] === csr.geomCount[inE];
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

    const banned = new IdMap(1 << 16);
    let applied = 0;
    let unresolved = 0;
    let uTurnsBanned = 0;

    const ban = (inE: number, outE: number) => {
      // IdMap reserves zero for empty slots.
      banned.set(inE * EDGE_LIMIT + outE + 1, 1);
    };

    // A road can have several only_ rules, like straight on or right. Collect them
    // first, or they would ban each other.
    const allowed = new Map<number, number[]>();
    const unsure = new Set<number>();

    for (const r of raw) {
      const via = vertexOf.get(r.viaNode);
      if (via === -1) { unresolved++; continue; }

      const ins: number[] = [];
      for (let i = inOffset[via]; i < inOffset[via + 1]; i++) {
        const edge = inEdge[i];
        if (csr.way[edge] === r.fromWay) ins.push(edge);
      }

      const outsTo: number[] = [];
      for (let i = csr.offset[via]; i < csr.offset[via + 1]; i++) {
        if (csr.way[i] === r.toWay) outsTo.push(i);
      }

      if (ins.length === 0 || outsTo.length === 0) { unresolved++; continue; }

      // Both roads should end at the junction. If one runs through it, there is no
      // way to tell which side the rule is about, unless it bans a U-turn.
      const isOnly = r.kind.startsWith('only_');
      const sameRoad = r.fromWay === r.toWay;
      const unclear = ins.length > 1 || outsTo.length > 1;
      if (unclear && (isOnly || !sameRoad)) {
        if (isOnly) ins.forEach(inE => unsure.add(inE));
        unresolved++;
        continue;
      }

      for (const inE of ins) {
        if (isOnly) {
          allowed.set(inE, [...(allowed.get(inE) ?? []), ...outsTo]);
        } else {
          for (const outE of outsTo) {
            if (!sameRoad || isUTurn(csr, inE, outE)) ban(inE, outE);
          }
        }
      }
      applied++;
    }

    for (const [inE, outs] of allowed) {
      if (unsure.has(inE)) continue; // A skipped rule may allow more roads than these.
      const at = csr.target[inE];
      for (let outE = csr.offset[at]; outE < csr.offset[at + 1]; outE++) {
        if (!outs.includes(outE)) ban(inE, outE);
      }
    }

    // Cars can drive up to a barrier from either side, but only turn back there.
    const blocked = new Set(csr.blocked);
    for (const at of blocked) {
      for (let i = inOffset[at]; i < inOffset[at + 1]; i++) {
        for (let outE = csr.offset[at]; outE < csr.offset[at + 1]; outE++) {
          if (!isUTurn(csr, inEdge[i], outE)) ban(inEdge[i], outE);
        }
      }
    }

    if (banUTurns) {
      for (let inE = 0; inE < e; inE++) {
        const head = csr.target[inE];
        if (blocked.has(head)) continue;

        const back: number[] = [];
        let waysOn = 0;
        for (let outE = csr.offset[head]; outE < csr.offset[head + 1]; outE++) {
          if (isUTurn(csr, inE, outE)) back.push(outE);
          else if (banned.get(inE * EDGE_LIMIT + outE + 1) === -1) waysOn++;
        }
        if (waysOn === 0) continue; // Allow U-turns at dead ends.

        for (const outE of back) ban(inE, outE);
        uTurnsBanned += back.length;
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
