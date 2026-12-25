import type { Csr } from '../graph/csr.ts';
import { bearing } from '../util/geo.ts';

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

function edgeBearing(csr: Csr, edge: number): number {
  const a = csr.source[edge];
  const b = csr.target[edge];
  return bearing(csr.lat[a], csr.lon[a], csr.lat[b], csr.lon[b]);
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

  push('depart', null, nameOf(edges[0]), 0);

  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    stepMetres += csr.length[e];
    stepSeconds += csr.time[e];

    const next = i + 1 < edges.length ? edges[i + 1] : -1;
    if (next === -1) break;

    if (isRoundabout(next) && !isRoundabout(e)) {
      let j = i + 1;
      let exits = 0;
      while (j < edges.length && isRoundabout(edges[j])) {
        stepMetres += csr.length[edges[j]];
        stepSeconds += csr.time[edges[j]];
        const v = csr.target[edges[j]];
        if (csr.offset[v + 1] - csr.offset[v] > 1) exits++;
        j++;
      }
      const leaveName = j < edges.length ? nameOf(edges[j]) : '';
      push('roundabout', null, leaveName, 0, Math.max(1, exits));
      i = j - 1;
      continue;
    }

    const nameNow = nameOf(e);
    const nameNext = nameOf(next);
    const angle = angleBetween(edgeBearing(csr, e), edgeBearing(csr, next));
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
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 10) * 10} m`;
}

export function formatInstructions(list: Maneuver[]): string[] {
  return list.map((m) => {
    const road = m.name || 'unnamed road';
    const dist = m.metres > 0 ? `  (${metres(m.metres)})` : '';

    switch (m.type) {
      case 'depart':
        return `Head out on ${road}`;
      case 'arrive':
        return `Arrive at your destination${dist}`;
      case 'roundabout':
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
