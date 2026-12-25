import { Reader, utf8 } from './reader.ts';

export interface Member {
  type: 'node' | 'way' | 'relation';
  ref: number;
  role: string;
}

export class TagView {
  strings: string[] = [];
  keys: number[] = [];
  vals: number[] = [];
  count = 0;

  get(key: string): string | undefined {
    const { strings, keys, vals, count } = this;
    for (let i = 0; i < count; i++) {
      if (strings[keys[i]] === key) return strings[vals[i]];
    }
    return undefined;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  get size(): number {
    return this.count;
  }

  toObject(): Record<string, string> {
    const out: Record<string, string> = {};
    for (let i = 0; i < this.count; i++) out[this.strings[this.keys[i]]] = this.strings[this.vals[i]];
    return out;
  }
}

export interface OsmHandler {
  node?(id: number, lat: number, lon: number, tags: TagView): void;
  // Copy tags and refs if you need them later.
  way?(id: number, refs: number[], tags: TagView): void;
  relation?(id: number, members: Member[], tags: TagView): void;
}

const MEMBER_TYPES = ['node', 'way', 'relation'] as const;

export function parsePrimitiveBlock(data: Uint8Array, handler: OsmHandler): void {
  const r = new Reader(data);

  const strings: string[] = [];
  const groups: Reader[] = [];
  let granularity = 100;
  let latOffset = 0;
  let lonOffset = 0;

  // The string table can come after the groups.
  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: readStringTable(r.sub(), strings); break;
      case 2: groups.push(r.sub()); break;
      case 17: granularity = r.varint(); break;
      case 19: latOffset = r.svarint(); break;
      case 20: lonOffset = r.svarint(); break;
      default: r.skip();
    }
  }

  const tags = new TagView();
  tags.strings = strings;

  for (const g of groups) {
    parseGroup(g, strings, tags, granularity, latOffset, lonOffset, handler);
  }
}

function readStringTable(r: Reader, out: string[]): void {
  while (!r.done) {
    const field = r.tag();
    if (field === 1) out.push(utf8(r.bytes()));
    else r.skip();
  }
}

function parseGroup(
  r: Reader,
  strings: string[],
  tags: TagView,
  granularity: number,
  latOffset: number,
  lonOffset: number,
  handler: OsmHandler,
): void {
  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: parseNode(r.sub(), tags, granularity, latOffset, lonOffset, handler); break;
      case 2: parseDenseNodes(r.sub(), strings, tags, granularity, latOffset, lonOffset, handler); break;
      case 3: parseWay(r.sub(), tags, handler); break;
      case 4: parseRelation(r.sub(), strings, tags, handler); break;
      default: r.skip();
    }
  }
}

function toDegrees(value: number, offset: number, granularity: number): number {
  return 1e-9 * (offset + granularity * value);
}

function parseNode(
  r: Reader,
  tags: TagView,
  granularity: number,
  latOffset: number,
  lonOffset: number,
  handler: OsmHandler,
): void {
  let id = 0;
  let lat = 0;
  let lon = 0;
  const keys: number[] = [];
  const vals: number[] = [];

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: id = r.svarint(); break;
      case 2: r.packedVarint(keys); break;
      case 3: r.packedVarint(vals); break;
      case 8: lat = r.svarint(); break;
      case 9: lon = r.svarint(); break;
      default: r.skip();
    }
  }

  if (!handler.node) return;
  tags.keys = keys;
  tags.vals = vals;
  tags.count = keys.length;
  handler.node(id, toDegrees(lat, latOffset, granularity), toDegrees(lon, lonOffset, granularity), tags);
}

function parseDenseNodes(
  r: Reader,
  strings: string[],
  tags: TagView,
  granularity: number,
  latOffset: number,
  lonOffset: number,
  handler: OsmHandler,
): void {
  const ids: number[] = [];
  const lats: number[] = [];
  const lons: number[] = [];
  const keysVals: number[] = [];

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: r.packedSvarint(ids); break;
      case 8: r.packedSvarint(lats); break;
      case 9: r.packedSvarint(lons); break;
      case 10: r.packedVarint(keysVals); break;
      default: r.skip();
    }
  }

  if (!handler.node) return;

  const keys: number[] = [];
  const vals: number[] = [];
  tags.keys = keys;
  tags.vals = vals;

  let id = 0;
  let lat = 0;
  let lon = 0;
  let kv = 0;

  for (let i = 0; i < ids.length; i++) {
    id += ids[i];
    lat += lats[i];
    lon += lons[i];

    keys.length = 0;
    vals.length = 0;
    if (kv < keysVals.length) {
      while (kv < keysVals.length && keysVals[kv] !== 0) {
        if (kv + 1 >= keysVals.length) {
          throw new Error(`dense keys_vals truncated mid-pair at index ${kv}`);
        }
        keys.push(keysVals[kv++]);
        vals.push(keysVals[kv++]);
      }
      kv++; // Skip the zero after each tag list.
    }
    tags.count = keys.length;

    handler.node(id, toDegrees(lat, latOffset, granularity), toDegrees(lon, lonOffset, granularity), tags);
  }
}

function parseWay(r: Reader, tags: TagView, handler: OsmHandler): void {
  let id = 0;
  const keys: number[] = [];
  const vals: number[] = [];
  const deltas: number[] = [];

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: id = r.varint(); break;
      case 2: r.packedVarint(keys); break;
      case 3: r.packedVarint(vals); break;
      case 8: r.packedSvarint(deltas); break;
      default: r.skip();
    }
  }

  if (!handler.way) return;

  let ref = 0;
  for (let i = 0; i < deltas.length; i++) {
    ref += deltas[i];
    deltas[i] = ref;
  }

  tags.keys = keys;
  tags.vals = vals;
  tags.count = keys.length;
  handler.way(id, deltas, tags);
}

function parseRelation(r: Reader, strings: string[], tags: TagView, handler: OsmHandler): void {
  let id = 0;
  const keys: number[] = [];
  const vals: number[] = [];
  const roles: number[] = [];
  const memIds: number[] = [];
  const types: number[] = [];

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: id = r.varint(); break;
      case 2: r.packedVarint(keys); break;
      case 3: r.packedVarint(vals); break;
      case 8: r.packedVarint(roles); break;
      case 9: r.packedSvarint(memIds); break;
      case 10: r.packedVarint(types); break;
      default: r.skip();
    }
  }

  if (!handler.relation) return;

  const members: Member[] = [];
  let ref = 0;
  for (let i = 0; i < memIds.length; i++) {
    ref += memIds[i];
    members.push({ type: MEMBER_TYPES[types[i]] ?? 'node', ref, role: strings[roles[i]] ?? '' });
  }

  tags.keys = keys;
  tags.vals = vals;
  tags.count = keys.length;
  handler.relation(id, members, tags);
}
