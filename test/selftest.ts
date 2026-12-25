import { rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBlobs } from '../src/pbf/blob.ts';
import { parsePrimitiveBlock } from '../src/pbf/primitive.ts';
import type { Member } from '../src/pbf/primitive.ts';
import { encodeOsm } from './osm_writer.ts';
import type { OsmNode } from './osm_writer.ts';
import { check, finish } from './check.ts';

// Test negative coordinates and IDs larger than 32 bits.
const NODES: OsmNode[] = [
  { id: 1,           lat: 42.3149, lon: -83.0364, tags: {} },
  { id: 2,           lat: 42.3155, lon: -83.0370, tags: { highway: 'residential' } },
  { id: 900,         lat: 42.3161, lon: -83.0381, tags: {} },
  { id: 12_345_678_901, lat: 42.3170, lon: -83.0399, tags: { name: 'Ouellette Ave', highway: 'motorway' } },
];

// Backward jumps test negative deltas.
const WAY_REFS = [12_345_678_901, 2, 900, 1];
const WAY_ID = 555_000_111;
const NEW_ID = -103; // JOSM gives new objects negative IDs.
const WAY_TAGS: Record<string, string> = { highway: 'residential', name: 'Ouellette Ave', oneway: 'yes' };

const REL_ID = 77_777;
const REL_TAGS: Record<string, string> = { type: 'restriction', restriction: 'no_left_turn' };
const REL_MEMBERS: Member[] = [
  { type: 'way',  ref: WAY_ID, role: 'from' },
  { type: 'node', ref: 900,    role: 'via' },
  { type: 'way',  ref: 42,     role: 'to' },
];

function near(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-7;
}

async function main(): Promise<void> {
  const path = join(tmpdir(), `selftest-${process.pid}.osm.pbf`);
  const file = encodeOsm({
    nodes: NODES,
    ways: [{ id: WAY_ID, refs: WAY_REFS, tags: WAY_TAGS }, { id: NEW_ID, refs: [1, 2], tags: {} }],
    relations: [{ id: REL_ID, members: REL_MEMBERS, tags: REL_TAGS }],
  }, -90);
  await writeFile(path, file);

  const gotNodes: OsmNode[] = [];
  const gotWays: { id: number; refs: number[]; tags: Record<string, string> }[] = [];
  const gotRels: { id: number; members: Member[]; tags: Record<string, string> }[] = [];
  const blobTypes: string[] = [];
  const accepted: number[] = [];
  let firstBlob = 0;

  try {
    for await (const blob of readBlobs(path)) {
      blobTypes.push(blob.type);
      firstBlob = blob.offset;
      if (blob.type !== 'OSMData') continue;
      parsePrimitiveBlock(blob.data, {
        node(id, lat, lon, tags) {
          gotNodes.push({ id, lat, lon, tags: tags.toObject() });
        },
        way(id, refs, tags) {
          gotWays.push({ id, refs: refs.slice(), tags: tags.toObject() });
        },
        relation(id, members, tags) {
          gotRels.push({ id, members, tags: tags.toObject() });
        },
      });
    }

    // Cut the file short, one byte at a time.
    for (let size = file.length - 1; size >= 0; size--) {
      await truncate(path, size);
      try {
        for await (const _ of readBlobs(path)) { /* only the framing */ }
        accepted.push(size);
      } catch {
        // This is what should happen.
      }
    }
  } finally {
    await rm(path, { force: true });
  }

  console.log('\nPBF decoder round-trip\n');

  check('blob framing', blobTypes, ['OSMHeader', 'OSMData']);
  check('node count', gotNodes.length, NODES.length);
  check('node ids (incl. > 2^32)', gotNodes.map(n => n.id), NODES.map(n => n.id));
  check('node tags', gotNodes.map(n => n.tags), NODES.map(n => n.tags));
  check(
    'node coords (negative lon)',
    gotNodes.every((n, i) => near(n.lat, NODES[i].lat) && near(n.lon, NODES[i].lon)),
    true,
  );

  check('way id', gotWays.map(w => w.id), [WAY_ID, NEW_ID]);
  check('way refs (negative deltas)', gotWays[0]?.refs, WAY_REFS);
  check('way tags', gotWays[0]?.tags, WAY_TAGS);

  check('relation id', gotRels.map(r => r.id), [REL_ID]);
  check('relation members', gotRels[0]?.members, REL_MEMBERS);
  check('relation tags', gotRels[0]?.tags, REL_TAGS);

  // A file that ends between two blobs looks complete.
  check('a cut file is an error', accepted, [firstBlob]);

  finish();
}

main();
