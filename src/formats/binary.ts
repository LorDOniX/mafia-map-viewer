/** Little-endian binary reader over an ArrayBuffer. */
export class BinaryReader {
  readonly view: DataView;
  readonly bytes: Uint8Array;
  pos = 0;

  constructor(buffer: ArrayBuffer | Uint8Array, offset = 0) {
    if (buffer instanceof Uint8Array) {
      this.view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      this.bytes = buffer;
    } else {
      this.view = new DataView(buffer);
      this.bytes = new Uint8Array(buffer);
    }
    this.pos = offset;
  }

  get length(): number {
    return this.view.byteLength;
  }
  get eof(): boolean {
    return this.pos >= this.view.byteLength;
  }

  u8(): number {
    return this.view.getUint8(this.pos++);
  }
  u16(): number {
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }
  i32(): number {
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }
  u32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  f32(): number {
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }
  vec2(): [number, number] {
    return [this.f32(), this.f32()];
  }
  vec3(): [number, number, number] {
    return [this.f32(), this.f32(), this.f32()];
  }
  /** Quaternion stored as W,X,Y,Z – returned as [x, y, z, w] (three.js order). */
  quatWXYZ(): [number, number, number, number] {
    const w = this.f32();
    const x = this.f32();
    const y = this.f32();
    const z = this.f32();
    return [x, y, z, w];
  }
  skip(n: number): void {
    this.pos += n;
  }
  /** Raw byte string of given length (latin1). */
  str(n: number): string {
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.bytes[this.pos + i]);
    this.pos += n;
    return s.replace(/\0+$/, "");
  }
  /** String prefixed by u8 length. */
  str8(): string {
    return this.str(this.u8());
  }
  /** String prefixed by u32 length. */
  str32(): string {
    return this.str(this.u32());
  }
  /** Zero-terminated string. */
  strz(): string {
    let s = "";
    let c: number;
    while (this.pos < this.length && (c = this.bytes[this.pos++]) !== 0) s += String.fromCharCode(c);
    return s;
  }
  /** Float32 array view-copy of `count` floats. */
  f32array(count: number): Float32Array {
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) out[i] = this.view.getFloat32(this.pos + i * 4, true);
    this.pos += count * 4;
    return out;
  }
  u16array(count: number): Uint16Array {
    const out = new Uint16Array(count);
    for (let i = 0; i < count; i++) out[i] = this.view.getUint16(this.pos + i * 2, true);
    this.pos += count * 2;
    return out;
  }
}
