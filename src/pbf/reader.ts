const POW32 = 4294967296;

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_BYTES = 2;
export const WIRE_FIXED32 = 5;

export class Reader {
  buf: Uint8Array;
  pos: number;
  end: number;

  constructor(buf: Uint8Array, pos = 0, end = -1) {
    this.buf = buf;
    this.pos = pos;
    this.end = end < 0 ? buf.length : end;
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  wireType = 0;

  tag(): number {
    const t = this.varint();
    this.wireType = t & 0x7;
    return t >>> 3;
  }

  varint(): number {
    const b = this.buf;
    let v: number;
    let byte: number;

    byte = b[this.pos++]; v = byte & 0x7f;         if (byte < 0x80) return v;
    byte = b[this.pos++]; v |= (byte & 0x7f) << 7;  if (byte < 0x80) return v;
    byte = b[this.pos++]; v |= (byte & 0x7f) << 14; if (byte < 0x80) return v;
    byte = b[this.pos++]; v |= (byte & 0x7f) << 21; if (byte < 0x80) return v;
    byte = b[this.pos];   v |= (byte & 0x0f) << 28;

    return this.varintTail(v);
  }

  private varintTail(low: number): number {
    const b = this.buf;
    let hi: number;
    let byte: number;

    byte = b[this.pos++]; hi  = (byte & 0x70) >> 4; if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x7f) << 3;  if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x7f) << 10; if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x7f) << 17; if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x7f) << 24; if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x01) << 31; if (byte < 0x80) return join(low, hi);

    throw new Error('varint exceeded 10 bytes');
  }

  svarint(): number {
    const n = this.varint();
    return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
  }

  private length(): number {
    const len = this.varint();
    if (len < 0 || len > this.end - this.pos) throw new Error(`bad field length ${len}`);
    return len;
  }

  bytes(): Uint8Array {
    const len = this.length();
    const start = this.pos;
    this.pos = start + len;
    return this.buf.subarray(start, this.pos);
  }

  string(): string {
    return utf8(this.bytes());
  }

  sub(): Reader {
    const len = this.length();
    const start = this.pos;
    this.pos = start + len;
    return new Reader(this.buf, start, this.pos);
  }

  packedVarint(out: number[]): number[] {
    // Read the length first because it moves the cursor.
    const len = this.length();
    const end = this.pos + len;
    while (this.pos < end) out.push(this.varint());
    return out;
  }

  packedSvarint(out: number[]): number[] {
    const len = this.length();
    const end = this.pos + len;
    while (this.pos < end) out.push(this.svarint());
    return out;
  }

  skip(): void {
    switch (this.wireType) {
      case WIRE_VARINT: this.varint(); break;
      case WIRE_BYTES: { const len = this.length(); this.pos += len; break; }
      case WIRE_FIXED64: this.pos += 8; break;
      case WIRE_FIXED32: this.pos += 4; break;
      default: throw new Error(`unknown wire type ${this.wireType}`);
    }
  }
}

// The high half keeps its sign, because new objects in OSM have negative IDs.
function join(low: number, hi: number): number {
  return hi * POW32 + (low >>> 0);
}

const decoder = new TextDecoder('utf-8');

export function utf8(b: Uint8Array): string {
  return decoder.decode(b);
}

export function readU32BE(b: Uint8Array, pos: number): number {
  return ((b[pos] << 24) | (b[pos + 1] << 16) | (b[pos + 2] << 8) | b[pos + 3]) >>> 0;
}
