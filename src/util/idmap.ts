const EMPTY = 0;

const MAX_LOAD = 0.7;

export class IdMap {
  private keys: Float64Array;
  private vals: Uint32Array;
  private mask: number;
  private limit: number;
  size = 0;

  constructor(initialCapacity = 1 << 16) {
    let cap = 1;
    while (cap < initialCapacity) cap <<= 1;
    this.keys = new Float64Array(cap);
    this.vals = new Uint32Array(cap);
    this.mask = cap - 1;
    this.limit = Math.floor(cap * MAX_LOAD);
  }

  get capacity(): number {
    return this.keys.length;
  }

  private hash(id: number): number {
    const lo = id >>> 0;
    const hi = Math.floor(id / 4294967296);
    let h = lo ^ Math.imul(hi, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) & this.mask;
  }

  // Returns -1 for a missing key.
  get(id: number): number {
    const { keys, mask } = this;
    let i = this.hash(id);
    for (;;) {
      const k = keys[i];
      if (k === id) return this.vals[i];
      if (k === EMPTY) return -1;
      i = (i + 1) & mask;
    }
  }

  has(id: number): boolean {
    return this.get(id) !== -1;
  }

  set(id: number, value: number): void {
    const { keys, mask } = this;
    let i = this.hash(id);
    for (;;) {
      const k = keys[i];
      if (k === id) { this.vals[i] = value; return; }
      if (k === EMPTY) {
        keys[i] = id;
        this.vals[i] = value;
        if (++this.size > this.limit) this.grow();
        return;
      }
      i = (i + 1) & mask;
    }
  }

  increment(id: number, delta = 1): number {
    const { keys, mask } = this;
    let i = this.hash(id);
    for (;;) {
      const k = keys[i];
      if (k === id) {
        const next = Math.min(this.vals[i] + delta, 0xffffffff);
        this.vals[i] = next;
        return next;
      }
      if (k === EMPTY) {
        keys[i] = id;
        this.vals[i] = delta;
        if (++this.size > this.limit) this.grow();
        return delta;
      }
      i = (i + 1) & mask;
    }
  }

  private grow(): void {
    const oldKeys = this.keys;
    const oldVals = this.vals;
    const cap = oldKeys.length * 2;

    this.keys = new Float64Array(cap);
    this.vals = new Uint32Array(cap);
    this.mask = cap - 1;
    this.limit = Math.floor(cap * MAX_LOAD);

    const { keys, vals, mask } = this;
    for (let j = 0; j < oldKeys.length; j++) {
      const id = oldKeys[j];
      if (id === EMPTY) continue;
      let i = this.hash(id);
      while (keys[i] !== EMPTY) i = (i + 1) & mask;
      keys[i] = id;
      vals[i] = oldVals[j];
    }
  }

  forEach(fn: (id: number, value: number) => void): void {
    const { keys, vals } = this;
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] !== EMPTY) fn(keys[i], vals[i]);
    }
  }

  get bytes(): number {
    return this.keys.length * 12;
  }
}
