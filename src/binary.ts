import { TextDecoder, types } from 'util';
import type { PlistObject, PlistPrimitive, PlistValue } from './index';

const UNSUPPORTED = Symbol();
const ACTIVE = Symbol();
const UTF16 = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true });
const MAX_FAST_DEPTH = 64;
const MAX_FAST_OBJECTS = 1_000_000;
const EPOCH_SECONDS = 978307200;

export function tryParseBinary(bytes: Buffer): PlistValue | undefined {
  if (!Buffer.isBuffer(bytes) || bytes.length < 41 || bytes[0] !== 0x62
      || bytes.toString('latin1', 0, 8) !== 'bplist00' || types.isSharedArrayBuffer(bytes.buffer)) {
    return undefined;
  }
  try {
    return new BinaryReader(bytes).read();
  } catch (error) {
    if (error === UNSUPPORTED) return undefined;
    throw error;
  }
}

class BinaryReader {
  private readonly view: DataView;
  private readonly cache: (PlistPrimitive | typeof ACTIVE | undefined)[];
  private dictionaryLayouts?: Uint32Array;
  private readonly table: number;
  private readonly offsetWidth: number;
  private readonly refWidth: number;
  private readonly root: number;
  private budget: number;
  private copyBudget: number;

  constructor(private readonly bytes: Buffer) {
    const view = this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const trailer = bytes.length - 32;
    this.offsetWidth = bytes[trailer + 6];
    this.refWidth = bytes[trailer + 7];
    if (!this.supportsWidth(this.offsetWidth) || !this.supportsWidth(this.refWidth)
        || view.getUint32(trailer + 8) || view.getUint32(trailer + 16) || view.getUint32(trailer + 24)) {
      throw UNSUPPORTED;
    }
    const count = view.getUint32(trailer + 12);
    this.root = view.getUint32(trailer + 20);
    this.table = view.getUint32(trailer + 28);
    if (this.root >= count || count > MAX_FAST_OBJECTS || this.table < 8
        || this.table + count * this.offsetWidth > trailer) {
      throw UNSUPPORTED;
    }

    this.cache = new Array(count).fill(undefined);
    // Match libplist's node expansion budget and bound copies made by this path.
    this.budget = count * 16 + 65536;
    this.copyBudget = bytes.length * 2;
  }

  read(): PlistValue {
    return this.resolve(this.root, 0);
  }

  private supportsWidth(width: number): boolean {
    return width === 1 || width === 2 || width === 4;
  }

  private uint(offset: number, width: number): number {
    if (width === 1) return this.bytes[offset];
    if (width === 2) return this.view.getUint16(offset);
    return this.view.getUint32(offset);
  }

  private span(offset: number, size: number): void {
    if (size > this.table - offset) throw UNSUPPORTED;
  }

  private resolve(index: number, depth: number): PlistValue {
    if (--this.budget < 0 || depth > MAX_FAST_DEPTH || index >= this.cache.length) throw UNSUPPORTED;
    // Mutable values are rebuilt for each reference, as in libplist.
    const cached = this.cache[index];
    if (cached === ACTIVE) throw UNSUPPORTED;
    if (cached !== undefined) return cached;
    const offset = this.uint(this.table + index * this.offsetWidth, this.offsetWidth);
    if (offset < 8 || offset >= this.table) throw UNSUPPORTED;

    const marker = this.bytes[offset];
    const type = marker >> 4;
    let length = marker & 15;
    let start = offset + 1;
    let value: string;
    switch (marker) {
      case 0x00:
        return this.cache[index] = null;
      case 0x08:
        return this.cache[index] = false;
      case 0x09:
        return this.cache[index] = true;
      case 0x10:
      case 0x11:
      case 0x12: {
        const width = 1 << length;
        this.span(start, width);
        return this.cache[index] = this.uint(start, width);
      }
      case 0x13: {
        this.span(start, 8);
        const integer = this.view.getInt32(start) * 0x100000000 + this.view.getUint32(start + 4);
        return this.cache[index] = Number.isSafeInteger(integer) ? integer : this.view.getBigInt64(start);
      }
      case 0x14: {
        this.span(start, 16);
        if (this.view.getBigUint64(start) !== 0n) throw UNSUPPORTED;
        const integer = this.view.getBigUint64(start + 8);
        const number = Number(integer);
        return this.cache[index] = Number.isSafeInteger(number) ? number : integer;
      }
      case 0x22:
        this.span(start, 4);
        return this.cache[index] = this.view.getFloat32(start);
      case 0x23:
        this.span(start, 8);
        return this.cache[index] = this.view.getFloat64(start);
      case 0x33:
        this.span(start, 8);
        return new Date(Math.round((this.view.getFloat64(start) + EPOCH_SECONDS) * 1000));
      case 0x80:
      case 0x81:
      case 0x82:
      case 0x83: {
        const width = length + 1;
        this.span(start, width);
        return { UID: width === 3 ? this.view.getUint16(start) * 256 + this.bytes[start + 2] : this.uint(start, width) };
      }
    }

    if (length === 15) {
      this.span(start, 1);
      const sizeMarker = this.bytes[start++];
      if (sizeMarker < 0x10 || sizeMarker > 0x12) throw UNSUPPORTED;
      const width = 1 << (sizeMarker - 0x10);
      this.span(start, width);
      length = this.uint(start, width);
      start += width;
    }

    switch (type) {
      case 4:
        this.span(start, length);
        this.copyBudget -= length;
        if (this.copyBudget < 0) throw UNSUPPORTED;
        return Buffer.from(new Uint8Array(this.bytes.buffer, this.bytes.byteOffset + start, length));
      case 5: {
        this.span(start, length);
        const text = this.bytes.toString('utf8', start, start + length);
        const nul = text.indexOf('\0');
        value = nul === -1 ? text : text.slice(0, nul);
        break;
      }
      case 6:
        if (!length) throw UNSUPPORTED;
        this.span(start, length * 2);
        try {
          value = UTF16.decode(new Uint8Array(this.bytes.buffer, this.bytes.byteOffset + start, length * 2));
        } catch (error) {
          if (error instanceof TypeError) throw UNSUPPORTED;
          throw error;
        }
        break;
      case 10:
      case 12:
        return this.array(index, depth, start, length);
      case 13:
        return this.dictionary(index, depth, start, length);
      default:
        throw UNSUPPORTED;
    }

    return this.cache[index] = value;
  }

  private array(index: number, depth: number, start: number, length: number): PlistValue[] {
    const width = this.refWidth;
    this.span(start, length * width);
    if (length > this.budget) throw UNSUPPORTED;
    this.cache[index] = ACTIVE;
    const value = new Array<PlistValue>(length);
    for (let i = 0; i < length; i++, start += width) {
      value[i] = this.resolve(this.uint(start, width), depth + 1);
    }
    this.cache[index] = undefined;
    return value;
  }

  private hasRepeatedKeys(depth: number, start: number, size: number): boolean {
    const layouts = this.dictionaryLayouts ??= new Uint32Array((MAX_FAST_DEPTH + 1) * 2);
    const slot = depth * 2;
    const previous = layouts[slot];
    const previousSize = layouts[slot + 1];
    layouts[slot] = start;
    layouts[slot + 1] = size;
    if (previous === 0 || size !== previousSize) return false;

    let i = 0;
    for (; i + 4 <= size; i += 4) {
      if (this.view.getUint32(start + i) !== this.view.getUint32(previous + i)) return false;
    }
    for (; i < size; i++) {
      if (this.bytes[start + i] !== this.bytes[previous + i]) return false;
    }
    return true;
  }

  private dictionary(index: number, depth: number, start: number, length: number): PlistObject {
    const width = this.refWidth;
    this.span(start, length * width * 2);
    if (length * 2 > this.budget) throw UNSUPPORTED;
    this.cache[index] = ACTIVE;
    // Repeated key layouts benefit from reusing ordinary dictionary shapes.
    const ordinary = this.cache.length >= 128 && length <= 16 && this.hasRepeatedKeys(depth, start, length * width);
    const value: PlistObject = ordinary ? {} : Object.create(null);
    let entry = start + length * width;
    for (let i = 0; i < length; i++, start += width, entry += width) {
      const key = this.resolve(this.uint(start, width), depth + 1);
      if (typeof key !== 'string') throw UNSUPPORTED;
      const child = this.resolve(this.uint(entry, width), depth + 1);
      if (ordinary && key in Object.prototype) {
        const descriptor = { __proto__: null, value: child, writable: true, enumerable: true, configurable: true };
        Object.defineProperty(value, key, descriptor);
      } else {
        value[key] = child;
      }
    }
    this.cache[index] = undefined;
    return ordinary ? value : Object.setPrototypeOf(value, Object.prototype);
  }
}
