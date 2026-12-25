import type { Csr } from '../graph/csr.ts';
import { isUTurn } from '../graph/restrictions.ts';
import { bearing, haversine } from '../util/geo.ts';

export type Modifier =
  | 'straight' | 'slight left' | 'left' | 'sharp left'
  | 'slight right' | 'right' | 'sharp right' | 'uturn';

export type ManeuverType = 'depart' | 'turn' | 'continue' | 'roundabout' | 'arrive';

export interface Maneuver {
  type: ManeuverType;
  modifier: Modifier | null;
  name: string;
  metres: number;
  seconds: number;
  // Left is negative, right is positive.
  angle: number;
  exit?: number;
}

function classify(angle: number): Modifier {
  const a = Math.abs(angle);
  if (a < 20) return 'straight';
  if (a < 45) return angle < 0 ? 'slight left' : 'slight right';
  if (a < 120) return angle < 0 ? 'left' : 'right';
  if (a < 160) return angle < 0 ? 'sharp left' : 'sharp right';
  return 'uturn';
}

function angleBetween(from: number, to: number): number {
  let d = to - from;
  while (d > 180) d -= 360;
  while (d <= -180) d += 360;
  return d;
}

// Compass direction of the first 20 m of a road, or of the last 20 m. The line
// between its junctions is no use here because the road can curve.
function bearingAt(csr: Csr, edge: number, side: 'start' | 'end', metres = 20): number {
  const shape: number[] = [];
  csr.edgeShape(edge, shape);
  const points: [number, number][] = [];
  for (let i = 0; i < shape.length; i += 2) points.push([shape[i], shape[i + 1]]);
  if (side === 'end') points.reverse();

  const junction = points[0];
  let [lat, lon] = junction;
  let left = metres;
  for (const [nextLat, nextLon] of points.slice(1)) {
    const d = haversine(lat, lon, nextLat, nextLon);
    const part = d > left ? left / d : 1;
    lat += (nextLat - lat) * part;
    lon += (nextLon - lon) * part;
    left -= d;
    if (left <= 0) break;
  }

  return side === 'start'
    ? bearing(junction[0], junction[1], lat, lon)
    : bearing(lat, lon, junction[0], junction[1]);
}

export function buildInstructions(csr: Csr, edges: ArrayLike<number>): Maneuver[] {
  const out: Maneuver[] = [];
  if (edges.length === 0) return out;

  const nameOf = (e: number) => csr.names[csr.name[e]] ?? '';
  const isRoundabout = (e: number) => (csr.flags[e] & 1) !== 0;

  let stepMetres = 0;
  let stepSeconds = 0;

  const push = (type: ManeuverType, modifier: Modifier | null, name: string, angle: number, exit?: number) => {
    if (out.length > 0) {
      const prev = out[out.length - 1];
      prev.metres = stepMetres;
      prev.seconds = stepSeconds;
    }
    stepMetres = 0;
    stepSeconds = 0;
    const m: Maneuver = { type, modifier, name, metres: 0, seconds: 0, angle };
    if (exit !== undefined) m.exit = exit;
    out.push(m);
  };

  const drive = (e: number) => {
    stepMetres += csr.length[e];
    stepSeconds += csr.time[e];
  };

  const roadsFrom = (v: number) => {
    const count = csr.offset[v + 1] - csr.offset[v];
    return Array.from({ length: count }, (_, k) => csr.offset[v] + k);
  };

  // Number of the exit onto edges[j], after driving around from edges[i].
  const exitNumber = (i: number, j: number): number => {
    // Follow the roundabout all the way around to find its middle.
    const ring = Array.from(edges).slice(i, j);
    while (ring.length < 100) {
      const last = ring[ring.length - 1];
      if (csr.target[last] === csr.source[ring[0]]) break;
      const next = roadsFrom(csr.target[last]).find(e => isRoundabout(e) && !isUTurn(csr, last, e));
      if (next === undefined) break; // Cut off by the edge of the map.
      ring.push(next);
    }
    const shape: number[] = [];
    for (const e of ring) csr.edgeShape(e, shape);
    const average = (first: number) =>
      shape.reduce((sum, x, k) => k % 2 === first ? sum + x : sum, 0) / (shape.length / 2);
    const middle = [average(0), average(1)];

    // Roads can share a junction. Sort them by their angle from the line that points
    // straight out of the roundabout. Traffic passes the smallest angle first.
    const angle = (v: number, road: number) =>
      angleBetween(bearing(middle[0], middle[1], csr.lat[v], csr.lon[v]), road);
    const side = Math.sign(angle(csr.source[edges[i]], bearingAt(csr, edges[i], 'start', 1)));

    let count = 1;
    for (let k = i; k <= j; k++) {
      const v = csr.source[edges[k]];

      // Roads into the middle are not exits. They point further in than the roundabout does.
      const came = ring.at(k - i - 1)!;
      const goes = ring[(k - i) % ring.length];
      let after = csr.target[came] === v ? side * angle(v, bearingAt(csr, came, 'end', 1) + 180) - 30 : -Infinity;
      let before = csr.source[goes] === v ? side * angle(v, bearingAt(csr, goes, 'start', 1)) + 30 : Infinity;

      if (k === i) after = i > 0 ? Math.max(after, side * angle(v, bearingAt(csr, edges[i - 1], 'end') + 180)) : Infinity;
      if (k === j) before = Math.min(before, side * angle(v, bearingAt(csr, edges[j], 'start')));

      for (const e of roadsFrom(v)) {
        if (isRoundabout(e) || (k === i && i > 0 && isUTurn(csr, edges[i - 1], e))) continue;
        const a = side * angle(v, bearingAt(csr, e, 'start'));
        if (a > after && a < before) count++;
      }
    }
    return count;
  };

  // Drive around the roundabout from edge i and return the first edge after it.
  const goAround = (i: number): number => {
    let j = i;
    while (j < edges.length && isRoundabout(edges[j])) j++;

    // The trip can also start or end inside the roundabout.
    const leaves = j < edges.length;
    if (!leaves && i > 0) push('roundabout', null, '', 0);
    for (let k = i; k < j; k++) drive(edges[k]);
    if (leaves) push('roundabout', null, nameOf(edges[j]), 0, exitNumber(i, j));
    return j;
  };

  push('depart', null, nameOf(edges[0]), 0);

  for (let i = isRoundabout(edges[0]) ? goAround(0) : 0; i < edges.length; i++) {
    const e = edges[i];
    drive(e);
    if (i + 1 === edges.length) break;

    const next = edges[i + 1];
    if (isRoundabout(next)) {
      i = goAround(i + 1) - 1;
      continue;
    }

    const nameNow = nameOf(e);
    const nameNext = nameOf(next);
    const angle = angleBetween(bearingAt(csr, e, 'end'), bearingAt(csr, next, 'start'));
    const modifier = classify(angle);

    const nameChanged = nameNow !== nameNext;
    const sharp = modifier !== 'straight';

    if (!nameChanged && !sharp) continue;
    if (!nameChanged && (modifier === 'slight left' || modifier === 'slight right')) continue;

    push(nameChanged && !sharp ? 'continue' : 'turn', modifier, nameNext, angle);
  }

  push('arrive', null, nameOf(edges[edges.length - 1]), 0);
  return out;
}

function metres(m: number): string {
  const rounded = Math.round(m / 10) * 10;
  return rounded >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${rounded} m`;
}

export function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  const h = Math.floor(minutes / 60);
  return h > 0 ? `${h}h ${minutes % 60}m` : `${minutes}m`;
}

export function formatInstructions(list: Maneuver[]): string[] {
  return list.map((m) => {
    const road = m.name || 'unnamed road';
    const dist = m.metres > 0 ? `  (${metres(m.metres)})` : '';

    switch (m.type) {
      case 'depart':
        return `Head out on ${road}${dist}`;
      case 'arrive':
        return 'Arrive at your destination';
      case 'roundabout':
        if (m.exit === undefined) return `Enter the roundabout${dist}`;
        return `At the roundabout, take exit ${m.exit} onto ${road}${dist}`;
      case 'continue':
        return `Continue onto ${road}${dist}`;
      case 'turn':
      default:
        if (m.modifier === 'uturn') return `Make a U-turn onto ${road}${dist}`;
        if (m.modifier === 'straight') return `Continue onto ${road}${dist}`;
        return `Turn ${m.modifier} onto ${road}${dist}`;
    }
  });
}
