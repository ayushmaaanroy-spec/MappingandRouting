import { readBlobs } from '../pbf/blob.ts';
import { parsePrimitiveBlock } from '../pbf/primitive.ts';
import type { TagView } from '../pbf/primitive.ts';
import { IdMap } from '../util/idmap.ts';
import { Vec, u32, i32, f32, f64 } from '../util/vec.ts';
import { haversine, toFixed } from '../util/geo.ts';
import { blocksCars, evaluateWay, FORWARD, BACKWARD } from './profile.ts';

export interface ExtractStats {
  routableWays: number;
  referencedNodes: number;
  vertices: number;
  edges: number;
  totalKm: number;
  droppedWays: number;
  missingNodes: number;
  restrictions: number;
  viaWayRestrictions: number;
  seconds: number;
}

export interface RawRestriction {
  fromWay: number;
  viaNode: number;
  toWay: number;
  kind: string;
}

export interface RoadGraph {
  vertexLat: Int32Array;
  vertexLon: Int32Array;

  edgeFrom: Uint32Array;
  edgeTo: Uint32Array;
  edgeLength: Float32Array; // metres
  edgeTime: Float32Array; // seconds
  edgeWay: Float64Array;
  edgeName: Uint32Array;
  edgeFlags: Uint8Array; // Bit 0 for roundabouts, bit 1 for reversed shapes, bit 2 for ramps.

  // Both directions share the same shape points.
  geomLat: Int32Array;
  geomLon: Int32Array;
  edgeGeomStart: Uint32Array;
  edgeGeomCount: Uint32Array;

  names: string[];

  vertexOsmId: Float64Array;
  blocked: Uint32Array; // Vertices with a barrier that cars can't pass.

  restrictions: RawRestriction[];

  // Exit numbers by OSM ID. The junction has one, and the ramp can have its own.
  junctionExit: Map<number, string>;
  rampExit: Map<number, string>;

  stats: ExtractStats;
}

const CAR_RESTRICTION_TYPES = ['restriction', 'restriction:motorcar', 'restriction:motor_vehicle'];

export const GEOM_REVERSED = 2;

export async function buildGraph(path: string, log = true): Promise<RoadGraph> {
  const started = performance.now();
  const say = (msg: string) => { if (log) process.stderr.write(msg); };

  const refCount = new IdMap(1 << 20);

  const wayId = f64(1 << 16);
  const wayForward = f32(1 << 16);
  const wayBackward = f32(1 << 16);
  const wayDir = new Vec(Uint8Array, 1 << 16);
  const wayRefStart = u32(1 << 16);
  const wayRefCount = u32(1 << 16);
  const wayRefs = f64(1 << 20);
  const wayName = u32(1 << 16);
  const wayFlags = new Vec(Uint8Array, 1 << 16);

  const names: string[] = [''];
  const nameIndex = new Map<string, number>([['', 0]]);

  const internName = (tags: TagView): number => {
    // An exit ramp can still have the ref of the highway it leaves. That isn't its name.
    const ref = tags.get('junction:ref') ? '' : tags.get('ref');
    const raw = tags.get('name') ?? ref ?? '';
    let idx = nameIndex.get(raw);
    if (idx === undefined) {
      idx = names.length;
      names.push(raw);
      nameIndex.set(raw, idx);
    }
    return idx;
  };

  let routableWays = 0;
  let droppedWays = 0;

  const restrictions: RawRestriction[] = [];
  let viaWayRestrictions = 0;

  const junctionExit = new Map<number, string>();
  const rampExit = new Map<number, string>();
  const saveExit = (map: Map<number, string>, id: number, number: string | undefined) => {
    const clean = number?.split(';').map(part => part.trim()).filter(Boolean).join('/');
    if (clean) map.set(id, clean);
  };

  say('  pass 1/3  scanning ways...');

  for await (const blob of readBlobs(path)) {
    if (blob.type !== 'OSMData') continue;
    parsePrimitiveBlock(blob.data, {
      relation(_id, members, tags) {
        const type = tags.get('type');
        if (!type || !CAR_RESTRICTION_TYPES.includes(type)) return;

        const kind = tags.get('restriction:motorcar') ?? tags.get('restriction:motor_vehicle') ??
                     tags.get('restriction');
        if (!kind || !/^(no|only)_/.test(kind)) return;
        if (kind.endsWith('_on_red')) return; // The turn is fine once the light is green.

        const except = tags.get('except');
        if (except && (except.includes('motorcar') || except.includes('motor_vehicle'))) return;

        const refsOf = (role: string, type: string) =>
          members.filter(m => m.role === role && m.type === type).map(m => m.ref);
        const from = refsOf('from', 'way');
        const to = refsOf('to', 'way');
        const [viaNode] = refsOf('via', 'node');
        if (from.length === 0 || to.length === 0) return;

        // Count via-way restrictions and skip them.
        if (viaNode === undefined) {
          if (refsOf('via', 'way').length > 0) viaWayRestrictions++;
          return;
        }

        // Rules like no_entry and no_exit can list several roads.
        for (const fromWay of from) {
          for (const toWay of to) restrictions.push({ fromWay, viaNode, toWay, kind });
        }
      },
      way(id, refs, tags) {
        const info = evaluateWay(tags);
        if (!info) { droppedWays++; return; }
        if (refs.length < 2) { droppedWays++; return; }

        routableWays++;
        wayId.push(id);
        wayForward.push(info.forwardSpeed);
        wayBackward.push(info.backwardSpeed);
        wayDir.push(info.direction);
        wayRefStart.push(wayRefs.length);
        wayRefCount.push(refs.length);
        wayName.push(internName(tags));
        wayFlags.push((info.roundabout ? 1 : 0) | (info.ramp ? 4 : 0));
        if (info.ramp) saveExit(rampExit, id, tags.get('junction:ref'));

        for (let i = 0; i < refs.length; i++) {
          wayRefs.push(refs[i]);
          // Count endpoints twice so they always become vertices.
          refCount.increment(refs[i], i === 0 || i === refs.length - 1 ? 2 : 1);
        }
      },
    });
  }

  say(`\r  pass 1/3  ${routableWays.toLocaleString()} routable ways, ` +
      `${refCount.size.toLocaleString()} nodes referenced, ` +
      `${restrictions.length.toLocaleString()} turn restrictions\n`);

  if (routableWays === 0) throw new Error(`${path} has no roads for cars`);

  const slotOf = new IdMap(refCount.capacity);
  const isJunction = new Vec(Uint8Array, refCount.size + 1);
  isJunction.length = refCount.size;

  let slots = 0;
  refCount.forEach((id, count) => {
    slotOf.set(id, slots);
    isJunction.set(slots, count >= 2 ? 1 : 0);
    slots++;
  });

  const nodeLat = new Int32Array(slots);
  const nodeLon = new Int32Array(slots);
  const nodeSeen = new Uint8Array(slots);
  const barriers: number[] = [];

  say('  pass 2/3  reading node coordinates...');

  for await (const blob of readBlobs(path)) {
    if (blob.type !== 'OSMData') continue;
    parsePrimitiveBlock(blob.data, {
      node(id, lat, lon, tags) {
        const slot = slotOf.get(id);
        if (slot === -1) return;
        nodeLat[slot] = toFixed(lat);
        nodeLon[slot] = toFixed(lon);
        nodeSeen[slot] = 1;
        if (tags.get('highway') === 'motorway_junction') saveExit(junctionExit, id, tags.get('ref'));
        if (blocksCars(tags)) {
          isJunction.set(slot, 1);
          barriers.push(slot);
        }
      },
    });
  }

  let missingNodes = 0;
  for (let i = 0; i < slots; i++) if (!nodeSeen[i]) missingNodes++;

  say(`\r  pass 2/3  ${slots.toLocaleString()} coordinates loaded` +
      (missingNodes ? `, ${missingNodes.toLocaleString()} missing (clipped at extract boundary)\n` : '\n'));

  const slotAt = (i: number) => slotOf.get(wayRefs.get(i));

  for (let w = 0; w < routableWays; w++) {
    const first = wayRefStart.get(w);
    const last = first + wayRefCount.get(w) - 1;

    // End the road where the map was cut off.
    for (let i = first; i <= last; i++) {
      if (nodeSeen[slotAt(i)]) continue;
      if (i > first) isJunction.set(slotAt(i - 1), 1);
      if (i < last) isJunction.set(slotAt(i + 1), 1);
    }

    // Split loops that start and end at the same junction, since an edge needs two.
    let from = first;
    for (let i = first + 1; i <= last; i++) {
      if (!isJunction.get(slotAt(i))) continue;
      if (slotAt(i) === slotAt(from) && i - from > 1) isJunction.set(slotAt((from + i) >> 1), 1);
      from = i;
    }
  }

  const vertexOf = new Int32Array(slots).fill(-1);
  let vertexCount = 0;
  for (let i = 0; i < slots; i++) {
    if (isJunction.get(i) && nodeSeen[i]) vertexOf[i] = vertexCount++;
  }

  const vertexLat = new Int32Array(vertexCount);
  const vertexLon = new Int32Array(vertexCount);
  const vertexOsmId = new Float64Array(vertexCount);
  slotOf.forEach((osmId, slot) => {
    const v = vertexOf[slot];
    if (v === -1) return;
    vertexLat[v] = nodeLat[slot];
    vertexLon[v] = nodeLon[slot];
    vertexOsmId[v] = osmId;
  });

  const edgeFrom = u32(1 << 18);
  const edgeTo = u32(1 << 18);
  const edgeLength = f32(1 << 18);
  const edgeTime = f32(1 << 18);
  const edgeWay = f64(1 << 18);
  const edgeName = u32(1 << 18);
  const edgeFlags = new Vec(Uint8Array, 1 << 18);
  const edgeGeomStart = u32(1 << 18);
  const edgeGeomCount = u32(1 << 18);
  const geomLat = i32(1 << 20);
  const geomLon = i32(1 << 20);

  say('  pass 3/3  cutting ways into edges...');

  let totalMetres = 0;

  const addEdge = (
    from: number, to: number, metres: number, speedKph: number,
    id: number, nameIdx: number, flags: number,
    geomStart: number, geomCount: number,
  ) => {
    edgeFrom.push(from);
    edgeTo.push(to);
    edgeLength.push(metres);
    edgeTime.push(metres / (speedKph / 3.6));
    edgeWay.push(id);
    edgeName.push(nameIdx);
    edgeFlags.push(flags);
    edgeGeomStart.push(geomStart);
    edgeGeomCount.push(geomCount);
  };

  const interior: number[] = [];

  for (let w = 0; w < routableWays; w++) {
    const start = wayRefStart.get(w);
    const count = wayRefCount.get(w);
    const dir = wayDir.get(w);
    const id = wayId.get(w);
    const nameIdx = wayName.get(w);
    const flags = wayFlags.get(w);

    let segStartSlot = -1;
    let prevSlot = -1;
    let metres = 0;
    interior.length = 0;

    for (let i = 0; i < count; i++) {
      const slot = slotOf.get(wayRefs.get(start + i));

      // Stop at missing nodes to avoid connecting gaps.
      if (slot === -1 || !nodeSeen[slot]) {
        segStartSlot = -1;
        prevSlot = -1;
        metres = 0;
        interior.length = 0;
        continue;
      }

      if (prevSlot !== -1) {
        metres += haversine(nodeLat[prevSlot], nodeLon[prevSlot], nodeLat[slot], nodeLon[slot]);
      }

      if (segStartSlot === -1) {
        if (vertexOf[slot] !== -1) { segStartSlot = slot; metres = 0; interior.length = 0; }
      } else if (vertexOf[slot] !== -1) {
        const a = vertexOf[segStartSlot];
        const b = vertexOf[slot];
        if (a !== b && metres > 0) {
          totalMetres += metres;

          const geomStart = geomLat.length;
          for (const s of interior) {
            geomLat.push(nodeLat[s]);
            geomLon.push(nodeLon[s]);
          }
          const geomCount = interior.length;

          if (dir & FORWARD) addEdge(a, b, metres, wayForward.get(w), id, nameIdx, flags, geomStart, geomCount);
          if (dir & BACKWARD) addEdge(b, a, metres, wayBackward.get(w), id, nameIdx, flags | GEOM_REVERSED, geomStart, geomCount);
        }
        segStartSlot = slot;
        metres = 0;
        interior.length = 0;
      } else if (segStartSlot !== -1) {
        interior.push(slot);
      }

      prevSlot = slot;
    }
  }

  const seconds = (performance.now() - started) / 1000;
  const totalKm = totalMetres / 1000;

  say(`\r  pass 3/3  ${edgeFrom.length.toLocaleString()} directed edges` + ' '.repeat(20) + '\n');

  return {
    vertexLat,
    vertexLon,
    vertexOsmId,
    blocked: Uint32Array.from(barriers, slot => vertexOf[slot]),
    restrictions,
    junctionExit,
    rampExit,
    edgeFrom: edgeFrom.trim(),
    edgeTo: edgeTo.trim(),
    edgeLength: edgeLength.trim(),
    edgeTime: edgeTime.trim(),
    edgeWay: edgeWay.trim(),
    edgeName: edgeName.trim(),
    edgeFlags: edgeFlags.trim(),
    edgeGeomStart: edgeGeomStart.trim(),
    edgeGeomCount: edgeGeomCount.trim(),
    geomLat: geomLat.trim(),
    geomLon: geomLon.trim(),
    names,
    stats: {
      routableWays,
      referencedNodes: refCount.size,
      vertices: vertexCount,
      edges: edgeFrom.length,
      totalKm,
      droppedWays,
      missingNodes,
      restrictions: restrictions.length,
      viaWayRestrictions,
      seconds,
    },
  };
}
