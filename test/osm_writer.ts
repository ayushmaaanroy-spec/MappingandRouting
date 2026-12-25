// Writes small .osm.pbf files for the tests.
import { deflateSync } from 'node:zlib';
import type { Member } from '../src/pbf/primitive.ts';

export interface OsmNode { id: number; lat: number; lon: number; tags: Record<string, string> }
export interface OsmWay { id: number; refs: number[]; tags: Record<string, string> }
export interface OsmRelation { id: number; members: Member[]; tags: Record<string, string> }
export interface OsmData { nodes: OsmNode[]; ways: OsmWay[]; relations: OsmRelation[] }

class Writer {
  bytes: number[] = [];

  varint(v: number): this {
    // Bitwise operators only work on 32 bits, so split it.
    let lo = v >>> 0;
    let hi = Math.floor(v / 4294967296) >>> 0;
    while (hi > 0 || lo > 0x7f) {
      this.bytes.push((lo & 0x7f) | 0x80);
      lo = ((lo >>> 7) | (hi << 25)) >>> 0;
      hi >>>= 7;
    }
    this.bytes.push(lo);
    return this;
  }

  svarint(v: number): this {
    return this.varint(v < 0 ? -v * 2 - 1 : v * 2);
  }

  tag(field: number, wire: number): this {
    return this.varint((field << 3) | wire);
  }

  bytesField(field: number, data: ArrayLike<number>): this {
    this.tag(field, 2).varint(data.length);
    for (let i = 0; i < data.length; i++) this.bytes.push(data[i]);
    return this;
  }

  stringField(field: number, s: string): this {
    return this.bytesField(field, new TextEncoder().encode(s));
  }

  varintField(field: number, v: number): this {
    return this.tag(field, 0).varint(v);
  }

  packedVarint(field: number, vals: number[]): this {
    const w = new Writer();
    for (const v of vals) w.varint(v);
    return this.bytesField(field, w.bytes);
  }

  packedSvarint(field: number, vals: number[]): this {
    const w = new Writer();
    for (const v of vals) w.svarint(v);
    return this.bytesField(field, w.bytes);
  }

  message(field: number, w: Writer): this {
    return this.bytesField(field, w.bytes);
  }

  toUint8(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

function deltas(values: number[]): number[] {
  const out: number[] = [];
  let prev = 0;
  for (const v of values) {
    out.push(v - prev);
    prev = v;
  }
  return out;
}

// Degrees to units of 100 nanodegrees.
function fixed(deg: number): number {
  return Math.round(deg * 1e9 / 100);
}

function primitiveBlock(data: OsmData, origin: number): Uint8Array {
  // 0 marks the end of a node's tags, so no real string can use it.
  const strings = [''];
  const index = new Map<string, number>([['', 0]]);
  const str = (s: string): number => {
    let i = index.get(s);
    if (i === undefined) {
      i = strings.length;
      strings.push(s);
      index.set(s, i);
    }
    return i;
  };
  const keys = (tags: Record<string, string>) => Object.keys(tags).map(str);
  const vals = (tags: Record<string, string>) => Object.values(tags).map(str);

  const group = new Writer();

  const dense = new Writer();
  dense.packedSvarint(1, deltas(data.nodes.map(n => n.id)));
  dense.packedSvarint(8, deltas(data.nodes.map(n => fixed(n.lat - origin))));
  dense.packedSvarint(9, deltas(data.nodes.map(n => fixed(n.lon - origin))));
  const kv: number[] = [];
  for (const n of data.nodes) {
    for (const [k, v] of Object.entries(n.tags)) kv.push(str(k), str(v));
    kv.push(0);
  }
  dense.packedVarint(10, kv);
  group.message(2, dense);

  for (const w of data.ways) {
    const way = new Writer();
    way.varintField(1, w.id);
    way.packedVarint(2, keys(w.tags));
    way.packedVarint(3, vals(w.tags));
    way.packedSvarint(8, deltas(w.refs));
    group.message(3, way);
  }

  for (const r of data.relations) {
    const rel = new Writer();
    rel.varintField(1, r.id);
    rel.packedVarint(2, keys(r.tags));
    rel.packedVarint(3, vals(r.tags));
    rel.packedVarint(8, r.members.map(m => str(m.role)));
    rel.packedSvarint(9, deltas(r.members.map(m => m.ref)));
    rel.packedVarint(10, r.members.map(m => ['node', 'way', 'relation'].indexOf(m.type)));
    group.message(4, rel);
  }

  const table = new Writer();
  for (const s of strings) table.stringField(1, s);

  const block = new Writer();
  block.message(1, table);
  block.message(2, group);
  block.varintField(17, 100); // granularity
  block.varintField(19, origin * 1e9); // lat_offset
  block.varintField(20, origin * 1e9); // lon_offset
  return block.toUint8();
}

function frame(type: string, payload: Uint8Array): Uint8Array {
  const compressed = deflateSync(payload);

  const blob = new Writer();
  blob.varintField(2, payload.length); // raw_size
  blob.bytesField(3, compressed); // zlib_data
  const blobBytes = blob.toUint8();

  const header = new Writer();
  header.stringField(1, type);
  header.varintField(3, blobBytes.length);
  const headerBytes = header.toUint8();

  const out = new Uint8Array(4 + headerBytes.length + blobBytes.length);
  new DataView(out.buffer).setUint32(0, headerBytes.length, false); // big-endian
  out.set(headerBytes, 4);
  out.set(blobBytes, 4 + headerBytes.length);
  return out;
}

// Coordinates are stored relative to the origin, which is in whole degrees.
export function encodeOsm(data: OsmData, origin = 0): Uint8Array {
  const headerBlock = new Writer();
  headerBlock.stringField(4, 'OsmSchema-V0.6'); // required_features
  const a = frame('OSMHeader', headerBlock.toUint8());
  const b = frame('OSMData', primitiveBlock(data, origin));
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
