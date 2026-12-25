type TypedArray = Float64Array | Float32Array | Uint32Array | Int32Array | Uint8Array;
type Ctor<T extends TypedArray> = { new (n: number): T; BYTES_PER_ELEMENT: number };

export class Vec<T extends TypedArray> {
  private ctor: Ctor<T>;
  data: T;
  length = 0;

  constructor(ctor: Ctor<T>, capacity = 1024) {
    this.ctor = ctor;
    this.data = new ctor(capacity);
  }

  push(v: number): number {
    if (this.length === this.data.length) this.reserve(this.data.length * 2);
    const i = this.length++;
    this.data[i] = v;
    return i;
  }

  reserve(n: number): void {
    if (n <= this.data.length) return;
    const next = new this.ctor(n);
    next.set(this.data as unknown as ArrayLike<number>);
    this.data = next;
  }

  get(i: number): number {
    return this.data[i];
  }

  set(i: number, v: number): void {
    this.data[i] = v;
  }

  // The result shares the original buffer.
  trim(): T {
    return this.data.subarray(0, this.length) as T;
  }

  get bytes(): number {
    return this.data.length * this.ctor.BYTES_PER_ELEMENT;
  }
}

export const f64 = (cap?: number) => new Vec(Float64Array, cap);
export const f32 = (cap?: number) => new Vec(Float32Array, cap);
export const u32 = (cap?: number) => new Vec(Uint32Array, cap);
export const i32 = (cap?: number) => new Vec(Int32Array, cap);
export const u8 = (cap?: number) => new Vec(Uint8Array, cap);
