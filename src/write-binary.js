'use strict';

const { types } = require('node:util');
const { UNSUPPORTED, checkArray, checkBuffer, dateMilliseconds, ownData, uidKeys } = require('./values');

const MAGIC = Buffer.from('bplist00');

function width(value) {
  return value < 0x100 ? 1 : value < 0x10000 ? 2 : value < 0x1000000 ? 3 : 4;
}

function integerWidth(value) {
  if (value < 0 || value > 0xffffffff) return 8;
  return value < 256 ? 1 : value < 65536 ? 2 : 4;
}

function put(output, value, offset, bytes) {
  if (bytes === 1) {
    output[offset] = value;
  } else if (bytes === 2) {
    output[offset] = value >>> 8;
    output[offset + 1] = value;
  } else if (bytes === 8) {
    output.writeBigInt64BE(BigInt(value), offset);
  } else {
    output.writeUIntBE(value, offset, bytes);
  }
  return offset + bytes;
}

function writeBinary(root) {
  try {
    return encodeBinary(root);
  } catch (error) {
    if (error === UNSUPPORTED) return undefined;
    throw error;
  }
}

function encodeBinary(root) {
  const values = [];
  const scalars = new Map();
  const keys = new Map();
  const dates = new Map();
  const ancestors = new Set();

  function append(tag, value, size, units = size) {
    const id = values.length;
    values.push({ tag, value, size, units });
    return id;
  }

  function string(value, key) {
    const cache = key ? keys : scalars;
    const existing = cache.get(value);
    if (existing !== undefined) return existing;
    if ((key && value.includes('\0')) || /[\uD800-\uDFFF]/u.test(value)) throw UNSUPPORTED;
    let id;
    if (/[^\x00-\x7f]/.test(value)) {
      id = append(0x60, value, value.length * 2, value.length);
    } else {
      id = append(0x50, value, value.length);
    }
    cache.set(value, id);
    return id;
  }

  function visit(value, depth = 0) {
    if (depth > 64 || types.isProxy(value)) throw UNSUPPORTED;
    if (typeof value === 'string') return string(value, false);
    if (value !== null && typeof value === 'object') {
      const proto = Object.getPrototypeOf(value);
      if (proto === Buffer.prototype) {
        checkBuffer(value);
        return append(0x40, value, value.length);
      }
      if (proto === Date.prototype) {
        const seconds = dateMilliseconds(value) / 1000 - 978307200;
        const existing = dates.get(seconds);
        if (existing !== undefined) return existing;
        const id = append(0x33, seconds, 8);
        dates.set(seconds, id);
        return id;
      }
      if (ancestors.has(value)) throw UNSUPPORTED;
      ancestors.add(value);
      const refs = [];
      let id;
      if (proto === Array.prototype) {
        checkArray(value);
        id = append(0xa0, refs, 0, value.length);
        for (let i = 0; i < value.length; i++) refs.push(visit(ownData(value, i) ?? null, depth + 1));
      } else {
        if (proto !== Object.prototype && proto !== null) throw UNSUPPORTED;
        const names = Object.keys(value);
        id = append(0xd0, refs, 0, 0);
        let last;
        for (const key of names) {
          const child = ownData(value, key);
          if (child === undefined) continue;
          last = key;
          refs.push(string(key, true), visit(child, depth + 1));
        }
        if (refs.length === 2 && uidKeys.has(last)) throw UNSUPPORTED;
        values[id].units = refs.length / 2;
      }
      ancestors.delete(value);
      return id;
    }
    const existing = scalars.get(value);
    if (existing !== undefined) return existing;
    let id;
    if (value === null || typeof value === 'boolean') {
      id = append(value === null ? 0 : value ? 0x09 : 0x08, value, 0);
    } else if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
      const bytes = value > 0x7fffffff ? 16 : integerWidth(value);
      id = append(0x10 | Math.log2(bytes), value, bytes);
    } else {
      throw UNSUPPORTED;
    }
    scalars.set(value, id);
    return id;
  }

  visit(root);
  const refWidth = width(values.length);
  let length = 8;
  for (const node of values) {
    if (node.tag >= 0xa0) node.size = node.value.length * refWidth;
    length += 1 + node.size;
    if (node.tag >= 0x40 && node.units >= 15) length += 1 + integerWidth(node.units);
  }

  if (length > 0xffffffff || values.length > 0xffffffff) throw UNSUPPORTED;
  const offsetWidth = width(length);
  const output = Buffer.allocUnsafe(length + values.length * offsetWidth + 32);
  MAGIC.copy(output);
  let cursor = 8;
  let offsets = length;
  for (const node of values) {
    offsets = put(output, cursor, offsets, offsetWidth);
    const { tag, value, size, units } = node;
    output[cursor++] = tag >= 0x40 ? tag | Math.min(15, units) : tag;
    if (tag >= 0x40 && units >= 15) {
      const bytes = integerWidth(units);
      output[cursor++] = 0x10 | Math.log2(bytes);
      cursor = put(output, units, cursor, bytes);
    }
    if (tag >= 0xa0) {
      if (tag === 0xd0) {
        for (let i = 0; i < value.length; i += 2) cursor = put(output, value[i], cursor, refWidth);
        for (let i = 1; i < value.length; i += 2) cursor = put(output, value[i], cursor, refWidth);
      } else {
        for (let i = 0; i < value.length; i++) cursor = put(output, value[i], cursor, refWidth);
      }
    } else if (tag === 0x40) {
      output.set(value, cursor);
      cursor += size;
    } else if (tag === 0x50) {
      for (let i = 0; i < value.length; i++) output[cursor++] = value.charCodeAt(i);
    } else if (tag === 0x60) {
      for (let i = 0; i < value.length; i++) cursor = put(output, value.charCodeAt(i), cursor, 2);
    } else if (tag === 0x33) {
      output.writeDoubleBE(value, cursor);
      cursor += 8;
    } else if (tag === 0x14) {
      output.fill(0, cursor, cursor + 8);
      cursor = put(output, value, cursor + 8, 8);
    } else if (tag >= 0x10) {
      cursor = put(output, value, cursor, size);
    }
  }
  output.fill(0, offsets);
  output[offsets + 6] = offsetWidth;
  output[offsets + 7] = refWidth;
  output.writeUInt32BE(values.length, offsets + 12);
  output.writeUInt32BE(length, offsets + 28);
  return output;
}

module.exports = { writeBinary };
