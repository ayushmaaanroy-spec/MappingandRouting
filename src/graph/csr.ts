import type { RoadGraph } from './extract.ts';
import { haversine, toFixed } from '../util/geo.ts';
import type { LatLon } from '../util/geo.ts';

const MAX_SNAP = 50_000; // metres

export interface Snap { vertex: number; metres: number }

export class Csr {
  // Edges for v start at offset[v] and stop before offset[v + 1].
  offset: Uint32Array;
  target: Uint32Array;
  time: Float32Array;
  length: Float32Array;
  way: Float64Array;
  name: Uint32Array;
  flags: Uint8Array;
  geomStart: Uint32Array;
  geomCount: Uint32Array;
  geomLat: Int32Array;
  geomLon: Int32Array;

  source: Uint32Array;

  lat: Int32Array;
  lon: Int32Array;
  osmId: Float64Array;
  blocked: Uint32Array;
  names: string[];
  junctionExit: Map<number, string>;
  rampExit: Map<number, string>;

  vertexCount: number;
  edgeCount: number;

  gridMinLat = 0;
  gridMinLon = 0;
  gridCols = 0;
  gridRows = 0;
  gridStep = 0;
  private cellStart: Uint32Array = new Uint32Array(0);
  private cellItems: Uint32Array = new Uint32Array(0);

  constructor(g: RoadGraph) {
    const v = g.vertexLat.length;
    const e = g.edgeFrom.length;
    this.vertexCount = v;
    this.edgeCount = e;
    this.lat = g.vertexLat;
    this.lon = g.vertexLon;
    this.osmId = g.vertexOsmId;
    this.blocked = g.blocked;
    this.names = g.names;
    this.junctionExit = g.junctionExit;
    this.rampExit = g.rampExit;

    const offset = new Uint32Array(v + 1);
    for (let i = 0; i < e; i++) offset[g.edgeFrom[i] + 1]++;
    for (let i = 0; i < v; i++) offset[i + 1] += offset[i];

    const cursor = offset.slice(0, v);
    const target = new Uint32Array(e);
    const time = new Float32Array(e);
    const length = new Float32Array(e);
    const way = new Float64Array(e);
    const name = new Uint32Array(e);
    const flags = new Uint8Array(e);
    const source = new Uint32Array(e);
    const geomStart = new Uint32Array(e);
    const geomCount = new Uint32Array(e);

    for (let i = 0; i < e; i++) {
      const p = cursor[g.edgeFrom[i]]++;
      target[p] = g.edgeTo[i];
      time[p] = g.edgeTime[i];
      length[p] = g.edgeLength[i];
      way[p] = g.edgeWay[i];
      name[p] = g.edgeName[i];
      flags[p] = g.edgeFlags[i];
      source[p] = g.edgeFrom[i];
      geomStart[p] = g.edgeGeomStart[i];
      geomCount[p] = g.edgeGeomCount[i];
    }

    this.offset = offset;
    this.target = target;
    this.time = time;
    this.length = length;
    this.way = way;
    this.name = name;
    this.flags = flags;
    this.source = source;
    this.geomStart = geomStart;
    this.geomCount = geomCount;
    this.geomLat = g.geomLat;
    this.geomLon = g.geomLon;

    this.buildGrid();
  }

  private buildGrid(): void {
    const n = this.vertexCount;
    if (n === 0) return;

    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (let i = 0; i < n; i++) {
      const la = this.lat[i], lo = this.lon[i];
      if (la < minLat) minLat = la;
      if (la > maxLat) maxLat = la;
      if (lo < minLon) minLon = lo;
      if (lo > maxLon) maxLon = lo;
    }

    // A road with a single node left at the edge of the map has a junction but no edges.
    const hasRoad = new Uint8Array(n);
    for (let e = 0; e < this.edgeCount; e++) {
      hasRoad[this.source[e]] = 1;
      hasRoad[this.target[e]] = 1;
    }

    const targetCells = Math.max(1, Math.ceil(n / 4));
    const spanLat = Math.max(1, maxLat - minLat);
    const spanLon = Math.max(1, maxLon - minLon);
    const step = Math.max(1, Math.round(Math.sqrt((spanLat * spanLon) / targetCells)));

    this.gridMinLat = minLat;
    this.gridMinLon = minLon;
    this.gridStep = step;
    this.gridCols = Math.floor(spanLon / step) + 1;
    this.gridRows = Math.floor(spanLat / step) + 1;

    const cells = this.gridCols * this.gridRows;
    const start = new Uint32Array(cells + 1);
    const cellOf = new Uint32Array(n);

    for (let i = 0; i < n; i++) {
      if (!hasRoad[i]) continue;
      const r = Math.floor((this.lat[i] - minLat) / step);
      const c = Math.floor((this.lon[i] - minLon) / step);
      const idx = r * this.gridCols + c;
      cellOf[i] = idx;
      start[idx + 1]++;
    }
    for (let i = 0; i < cells; i++) start[i + 1] += start[i];

    const cursor = start.slice(0, cells);
    const items = new Uint32Array(start[cells]);
    for (let i = 0; i < n; i++) if (hasRoad[i]) items[cursor[cellOf[i]]++] = i;

    this.cellStart = start;
    this.cellItems = items;
  }

  nearest(lat: number, lon: number): number {
    if (this.vertexCount === 0) return -1;

    // Look again from the other side of the world, in case the map crosses the
    // 180 degree line.
    const best = this.search(lat, lon, { vertex: -1, metres: Infinity });
    return this.search(lat, lon > 0 ? lon - toFixed(360) : lon + toFixed(360), best).vertex;
  }

  // Search in growing rings around the point, starting from the closest cell if
  // the point is outside the grid.
  private search(lat: number, lon: number, best: Snap): Snap {
    const { minLat, maxLat } = this.bounds();
    const cell = (value: number, min: number, count: number) =>
      Math.max(0, Math.min(count - 1, Math.floor((value - min) / this.gridStep)));
    const r0 = cell(lat, this.gridMinLat, this.gridRows);
    const c0 = cell(lon, this.gridMinLon, this.gridCols);

    // Cells are narrowest at the latitude furthest from the equator.
    const narrow = Math.min(toFixed(90), Math.max(Math.abs(lat), Math.abs(minLat), Math.abs(maxLat)));

    const maxRing = Math.max(this.gridRows, this.gridCols);

    for (let ring = 0; ring <= maxRing; ring++) {
      // Nothing in this ring or later ones can be closer than this.
      const gap = Math.max(0, ring - 1) * this.gridStep;
      if (haversine(narrow, 0, narrow, gap) > best.metres) break;

      const rLo = r0 - ring, rHi = r0 + ring;
      for (let r = Math.max(0, rLo); r <= Math.min(this.gridRows - 1, rHi); r++) {
        const across = r === rLo || r === rHi ? 1 : 2 * ring;
        for (let c = c0 - ring; c <= c0 + ring; c += across) {
          if (c < 0 || c >= this.gridCols) continue;

          const cell = r * this.gridCols + c;
          for (let k = this.cellStart[cell]; k < this.cellStart[cell + 1]; k++) {
            const v = this.cellItems[k];
            const d = haversine(lat, lon, this.lat[v], this.lon[v]);
            if (d < best.metres) best = { vertex: v, metres: d };
          }
        }
      }
    }

    return best;
  }

  // Nearest junction to a point in degrees, or null if the point isn't on this map.
  snap([lat, lon]: LatLon): Snap | null {
    const vertex = this.nearest(toFixed(lat), toFixed(lon));
    if (vertex === -1) return null;
    const metres = haversine(toFixed(lat), toFixed(lon), this.lat[vertex], this.lon[vertex]);
    return metres <= MAX_SNAP ? { vertex, metres } : null;
  }

  edgeShape(edge: number, out: number[]): void {
    const a = this.source[edge];
    const b = this.target[edge];
    const start = this.geomStart[edge];
    const count = this.geomCount[edge];
    const reversed = (this.flags[edge] & 2) !== 0;

    out.push(this.lat[a], this.lon[a]);
    for (let k = 0; k < count; k++) {
      const i = start + (reversed ? count - 1 - k : k);
      out.push(this.geomLat[i], this.geomLon[i]);
    }
    out.push(this.lat[b], this.lon[b]);
  }

  forEachVertexInBox(
    minLat: number, minLon: number, maxLat: number, maxLon: number,
    fn: (vertex: number) => void,
  ): void {
    if (this.vertexCount === 0) return;

    const rLo = Math.max(0, Math.floor((minLat - this.gridMinLat) / this.gridStep));
    const rHi = Math.min(this.gridRows - 1, Math.floor((maxLat - this.gridMinLat) / this.gridStep));
    const cLo = Math.max(0, Math.floor((minLon - this.gridMinLon) / this.gridStep));
    const cHi = Math.min(this.gridCols - 1, Math.floor((maxLon - this.gridMinLon) / this.gridStep));

    for (let r = rLo; r <= rHi; r++) {
      for (let c = cLo; c <= cHi; c++) {
        const cell = r * this.gridCols + c;
        for (let k = this.cellStart[cell]; k < this.cellStart[cell + 1]; k++) {
          const v = this.cellItems[k];
          if (this.lat[v] < minLat || this.lat[v] > maxLat) continue;
          if (this.lon[v] < minLon || this.lon[v] > maxLon) continue;
          fn(v);
        }
      }
    }
  }

  bounds(): { minLat: number; minLon: number; maxLat: number; maxLon: number } {
    return {
      minLat: this.gridMinLat,
      minLon: this.gridMinLon,
      maxLat: this.gridMinLat + this.gridRows * this.gridStep,
      maxLon: this.gridMinLon + this.gridCols * this.gridStep,
    };
  }

  get bytes(): number {
    return this.offset.byteLength + this.target.byteLength + this.time.byteLength +
           this.length.byteLength + this.way.byteLength +
           this.cellStart.byteLength + this.cellItems.byteLength;
  }
}
