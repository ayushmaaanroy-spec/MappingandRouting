// Loads small maps for the tests.
import { writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph } from '../src/graph/extract.ts';
import { Csr } from '../src/graph/csr.ts';
import { TurnTable } from '../src/graph/restrictions.ts';
import { expand } from '../src/graph/expanded.ts';
import { preprocess, ChQuery, roadSearchGraph } from '../src/route/ch.ts';
import { TurnAwareRouter } from '../src/route/ch_turn.ts';
import { encodeOsm } from './osm_writer.ts';
import type { OsmData, OsmRelation } from './osm_writer.ts';

export interface Router {
  csr: Csr;
  turns: TurnTable;
  road: ChQuery;
  turn: TurnAwareRouter;
}

export async function load(data: OsmData): Promise<Router> {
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

export function restriction(id: number, kind: string, from: number, via: number, to: number): OsmRelation {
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

export function stops(csr: Csr, source: number, edges: ArrayLike<number> | undefined): number[] | null {
  if (!edges) return null;
  return [csr.osmId[source], ...Array.from(edges, e => csr.osmId[csr.target[e]])];
}
