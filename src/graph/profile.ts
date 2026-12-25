import type { TagView } from '../pbf/primitive.ts';

export const FORWARD = 1;
export const BACKWARD = 2;
export const BOTH = FORWARD | BACKWARD;

export interface WayInfo {
  direction: number;
  forwardSpeed: number;
  backwardSpeed: number;
  roundabout: boolean;
}

const SPEEDS: Record<string, number> = {
  motorway: 100,
  motorway_link: 60,
  trunk: 85,
  trunk_link: 50,
  primary: 65,
  primary_link: 40,
  secondary: 55,
  secondary_link: 40,
  tertiary: 45,
  tertiary_link: 35,
  unclassified: 40,
  residential: 30,
  living_street: 10,
  service: 15,
  road: 30,
  track: 15,
};

const BLOCKED_ACCESS = new Set([
  'no', 'private', 'customers', 'delivery', 'agricultural', 'forestry',
  'emergency', 'permit', 'psv', 'bus', 'military', 'official',
]);

// Other barriers, like a plain gate or a toll booth, can be opened.
const SOLID_BARRIERS = new Set([
  'bollard', 'block', 'jersey_barrier', 'cycle_barrier', 'motorcycle_barrier', 'log', 'debris',
  'planter', 'bus_trap', 'sump_buster', 'fence', 'wall', 'guard_rail', 'stile', 'kissing_gate', 'turnstile',
]);

const ONEWAY_FORWARD = new Set(['yes', 'true', '1']);
const ONEWAY_BACKWARD = new Set(['-1', 'reverse']);
const ONEWAY_NONE = new Set(['no', 'false', '0']);

export function parseMaxspeed(raw: string | undefined): number | null {
  if (!raw) return null;

  const value = raw.trim().toLowerCase();
  if (value === 'none') return 130;
  if (value === 'walk') return 7;

  const match = /^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph)?$/.exec(value);
  if (!match) return null;

  const n = parseFloat(match[1]);
  if (!Number.isFinite(n) || n <= 0) return null;

  return match[2] === 'mph' ? n * 1.609344 : n;
}

// The most specific tag wins, and undefined means there was none. A list like
// "agricultural;forestry" is only closed if every value in it is.
function carsAllowed(tags: TagView): boolean | undefined {
  const rule = tags.get('motorcar') ?? tags.get('motor_vehicle') ?? tags.get('vehicle') ?? tags.get('access');
  return rule?.split(';').some(value => !BLOCKED_ACCESS.has(value.trim()));
}

export function blocksCars(node: TagView): boolean {
  const barrier = node.get('barrier');
  if (!barrier) return false;
  const allowed = carsAllowed(node);
  if (allowed !== undefined) return !allowed;
  return SOLID_BARRIERS.has(barrier) || node.get('locked') === 'yes';
}

export function evaluateWay(tags: TagView): WayInfo | null {
  const highway = tags.get('highway');
  if (!highway) return null;

  if (tags.get('area') === 'yes') return null;

  const base = SPEEDS[highway];
  if (base === undefined) return null;

  if (highway === 'construction' || highway === 'proposed') return null;

  const allowed = carsAllowed(tags);
  if (allowed === false) return null;
  if (allowed === undefined && tags.get('service') === 'emergency_access') return null;

  if (tags.get('barrier') === 'gate' && tags.get('access') === undefined && highway === 'track') return null;

  const speed = (key: string) => {
    const kph = parseMaxspeed(tags.get(key)) ?? parseMaxspeed(tags.get('maxspeed')) ?? base;
    return Math.max(5, Math.min(kph, 140));
  };

  const junction = tags.get('junction');
  const roundabout = junction === 'roundabout' || junction === 'circular';

  let direction = BOTH;
  const oneway = tags.get('oneway:motorcar') ?? tags.get('oneway:motor_vehicle') ?? tags.get('oneway');

  // The direction depends on the time of day, so leave it out.
  if (oneway === 'reversible') return null;

  if (oneway !== undefined) {
    if (ONEWAY_FORWARD.has(oneway)) direction = FORWARD;
    else if (ONEWAY_BACKWARD.has(oneway)) direction = BACKWARD;
    else if (ONEWAY_NONE.has(oneway)) direction = BOTH;
  } else if (roundabout || highway === 'motorway' || highway === 'motorway_link') {
    direction = FORWARD;
  }

  return {
    direction,
    forwardSpeed: speed('maxspeed:forward'),
    backwardSpeed: speed('maxspeed:backward'),
    roundabout,
  };
}

export const CLASS_RANK: Record<string, number> = {
  motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4,
  unclassified: 5, residential: 6, living_street: 7, service: 8, track: 9, road: 5,
  motorway_link: 0, trunk_link: 1, primary_link: 2, secondary_link: 3, tertiary_link: 4,
};
