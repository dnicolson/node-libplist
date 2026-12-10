import { WASI } from 'wasi';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { types } from 'util';

export type PlistPrimitive = string | number | bigint | boolean | null;
export type PlistValue = PlistPrimitive | Date | ArrayBuffer | ArrayBufferView | PlistObject | PlistArray;
export type PlistObject = { [key: string]: PlistValue };
export type PlistArray = PlistValue[];

enum NodeType {
  Boolean, Integer, Real, String, Array, Dictionary, Date, Data, Key, UID, Null,
}

type Wasm = {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(pointer: number): void;
  plist_free(node: number): void;
  plist_parse_node(bytes: number, length: number, format: number): number;
  plist_from_xml(bytes: number, length: number, node: number): number;
  plist_from_bin(bytes: number, length: number, node: number): number;
  plist_to_xml(node: number, output: number, length: number): number;
  plist_to_bin(node: number, output: number, length: number): number;
  plist_get_node_type(node: number): NodeType;
  plist_first_child(node: number): number;
  plist_next_child(node: number): number;
  plist_bytes(node: number, length: number): number;
  plist_integer(node: number): bigint;
  plist_int_val_is_negative(node: number): number;
  plist_bool_val_is_true(node: number): number;
  plist_real(node: number): number;
  plist_date_to_unix(node: number): number;
  plist_new_null(): number;
  plist_new_bool(value: number): number;
  plist_new_int(value: bigint): number;
  plist_new_uint(value: bigint): number;
  plist_new_real(value: number): number;
  plist_string_from_bytes(value: number, length: number): number;
  plist_new_data(value: number, length: bigint): number;
  plist_new_uid(value: bigint): number;
  plist_date_from_unix(seconds: number): number;
  plist_new_array(): number;
  plist_new_dict(): number;
  plist_array_append_item(array: number, value: number): void;
  plist_dict_set_item(dict: number, key: number, value: number): void;
  plist_get_parent(node: number): number;
};

const XML_FORMAT = 1;
const MIN_INT = -(1n << 63n);
const MAX_UINT = (1n << 64n) - 1n;
const MAX_UID = (1n << 32n) - 1n;

function jsInteger(value: bigint): number | bigint {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

function uidValue(value: PlistValue): bigint | undefined {
  if (typeof value !== 'bigint' && !(typeof value === 'number' && Number.isSafeInteger(value))) {
    return undefined;
  }
  const integer = BigInt(value);
  return integer >= 0n && integer <= MAX_UID ? integer : undefined;
}

class LibPlistWASI {
  private initialization?: Promise<void>;
  private wasm!: Wasm;

  init(): Promise<void> {
    this.initialization ??= this.load().catch((error) => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  private async load(): Promise<void> {
    const wasi = new WASI({ version: 'preview1', args: [], env: {}, preopens: {} });
    const wasmBuffer = await readFile(join(__dirname, '..', 'dist', 'libplist.wasm'));
    const { instance } = await WebAssembly.instantiate(wasmBuffer, { ...wasi.getImportObject() });
    wasi.start(instance);
    this.wasm = instance.exports as unknown as Wasm;
  }

  private withAllocation<T>(size: number, use: (pointer: number) => T): T {
    const pointer = this.wasm.malloc(Math.max(size, 1));
    if (!pointer) throw new Error('Failed to allocate plist memory');
    try {
      return use(pointer);
    } finally {
      this.wasm.free(pointer);
    }
  }

  private withBytes<T>(bytes: Uint8Array, use: (pointer: number, length: number) => T): T {
    return this.withAllocation(bytes.byteLength, (pointer) => {
      new Uint8Array(this.wasm.memory.buffer, pointer, bytes.byteLength).set(bytes);
      return use(pointer, bytes.byteLength);
    });
  }

  private view(): DataView {
    return new DataView(this.wasm.memory.buffer);
  }

  private copyBytes(pointer: number, length: number): Buffer {
    return Buffer.from(new Uint8Array(this.wasm.memory.buffer, pointer, length));
  }

  private nodeBytes(node: number, scratch: number): Buffer {
    const pointer = this.wasm.plist_bytes(node, scratch);
    return this.copyBytes(pointer, Number(this.view().getBigUint64(scratch, true)));
  }

  private readNode(node: number, scratch: number, xml: boolean): PlistValue {
    const wasm = this.wasm;
    switch (wasm.plist_get_node_type(node)) {
      case NodeType.Boolean:
        return Boolean(wasm.plist_bool_val_is_true(node));
      case NodeType.Integer: {
        const value = wasm.plist_integer(node);
        return jsInteger(wasm.plist_int_val_is_negative(node) ? value : BigInt.asUintN(64, value));
      }
      case NodeType.Real:
        return wasm.plist_real(node);
      case NodeType.String:
      case NodeType.Key:
        return this.nodeBytes(node, scratch).toString('utf8');
      case NodeType.Data:
        return this.nodeBytes(node, scratch);
      case NodeType.Date:
        return new Date(Math.round(wasm.plist_date_to_unix(node) * 1000));
      case NodeType.UID:
        return { UID: jsInteger(BigInt.asUintN(64, wasm.plist_integer(node))) };
      case NodeType.Null:
        return null;
      case NodeType.Array: {
        const values: PlistArray = [];
        for (let child = wasm.plist_first_child(node); child; child = wasm.plist_next_child(child)) {
          values.push(this.readNode(child, scratch, xml));
        }
        return values;
      }
      case NodeType.Dictionary: {
        const entries: [string, PlistValue][] = [];
        let key = wasm.plist_first_child(node);
        while (key) {
          const value = wasm.plist_next_child(key);
          if (!value) throw new Error('Invalid plist dictionary');
          entries.push([this.nodeBytes(key, scratch).toString('utf8'), this.readNode(value, scratch, xml)]);
          key = wasm.plist_next_child(value);
        }
        if (xml && entries.length === 1 && entries[0][0] === 'CF$UID') {
          const uid = uidValue(entries[0][1]);
          if (uid !== undefined) return { UID: jsInteger(uid) };
        }
        return Object.fromEntries(entries);
      }
      default:
        throw new Error('Unsupported plist node type');
    }
  }

  private newNode(value: PlistValue, ancestors: Set<object>): number {
    const wasm = this.wasm;
    if (value === null) return wasm.plist_new_null();
    if (typeof value === 'boolean') return wasm.plist_new_bool(Number(value));
    if (typeof value === 'string') {
      return this.withBytes(Buffer.from(value), (pointer, length) => wasm.plist_string_from_bytes(pointer, length));
    }
    if (typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0))) {
      const integer = BigInt(value);
      if (integer < MIN_INT || integer > MAX_UINT) throw new RangeError('Plist integer is outside the 64-bit range');
      return integer < 0n ? wasm.plist_new_int(integer) : wasm.plist_new_uint(integer);
    }
    if (typeof value === 'number') return wasm.plist_new_real(value);
    if (types.isDate(value)) {
      const milliseconds = value.getTime();
      if (!Number.isFinite(milliseconds)) throw new RangeError('Invalid plist date');
      return wasm.plist_date_from_unix(milliseconds / 1000);
    }
    if (types.isArrayBuffer(value) || ArrayBuffer.isView(value)) {
      const bytes = types.isArrayBuffer(value)
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return this.withBytes(bytes, (pointer, length) => wasm.plist_new_data(pointer, BigInt(length)));
    }
    if (typeof value !== 'object') throw new TypeError('Unsupported plist value');
    if (ancestors.has(value)) throw new TypeError('Cannot serialize a cyclic plist value');

    const array = Array.isArray(value);
    const entries = array
      ? Array.from(value, (item) => ['', item ?? null] as const)
      : Object.entries(value).filter(([, item]) => item !== undefined);
    if (!array && entries.length === 1) {
      const [key, candidate] = entries[0];
      if (key === 'UID' || key === 'CF$UID' || key === '$uid') {
        const uid = uidValue(candidate);
        if (uid !== undefined) return wasm.plist_new_uid(uid);
      }
    }

    const node = array ? wasm.plist_new_array() : wasm.plist_new_dict();
    if (!node) throw new Error('Failed to allocate plist node');
    ancestors.add(value);
    try {
      for (const [key, childValue] of entries) {
        const child = this.newNode(childValue, ancestors);
        if (!child) throw new Error('Failed to allocate plist node');
        try {
          if (array) {
            wasm.plist_array_append_item(node, child);
          } else {
            this.withBytes(Buffer.from(key + '\0'), (pointer) => wasm.plist_dict_set_item(node, pointer, child));
          }
          if (wasm.plist_get_parent(child) !== node) throw new Error('Failed to attach plist node');
        } catch (error) {
          if (!wasm.plist_get_parent(child)) wasm.plist_free(child);
          throw error;
        }
      }
      return node;
    } catch (error) {
      wasm.plist_free(node);
      throw error;
    } finally {
      ancestors.delete(value);
    }
  }

  private write(node: number, xml: boolean): Buffer {
    const wasm = this.wasm;
    return this.withAllocation(8, (output) => {
      this.view().setBigUint64(output, 0n, true);
      const error = xml ? wasm.plist_to_xml(node, output, output + 4) : wasm.plist_to_bin(node, output, output + 4);
      const pointer = this.view().getUint32(output, true);
      try {
        if (error || !pointer) throw new Error(xml ? 'Failed to convert to XML' : 'Failed to convert to binary');
        return this.copyBytes(pointer, this.view().getUint32(output + 4, true));
      } finally {
        if (pointer) wasm.free(pointer);
      }
    });
  }

  async parse(buffer: Buffer): Promise<PlistValue> {
    await this.init();
    return this.withAllocation(8, (scratch) => {
      const node = this.withBytes(buffer, (pointer, length) => this.wasm.plist_parse_node(pointer, length, scratch));
      if (!node) throw new Error('Failed to parse plist');
      try {
        const xml = this.view().getUint32(scratch, true) === XML_FORMAT;
        return this.readNode(node, scratch, xml);
      } finally {
        this.wasm.plist_free(node);
      }
    });
  }

  async parseFile(filePath: string): Promise<PlistValue> {
    return this.parse(await readFile(filePath));
  }

  private async encode(value: PlistValue, xml: boolean): Promise<Buffer> {
    await this.init();
    const node = this.newNode(value, new Set());
    if (!node) throw new Error('Failed to allocate plist node');
    try {
      return this.write(node, xml);
    } finally {
      this.wasm.plist_free(node);
    }
  }

  async toXml(value: PlistValue): Promise<string> {
    return (await this.encode(value, true)).toString('utf8');
  }

  toBinary(value: PlistValue): Promise<Buffer> {
    return this.encode(value, false);
  }

  private async convert(input: Buffer, xml: boolean): Promise<Buffer> {
    await this.init();
    return this.withAllocation(4, (output) => {
      this.view().setUint32(output, 0, true);
      const error = this.withBytes(input, (pointer, length) => xml
        ? this.wasm.plist_from_bin(pointer, length, output)
        : this.wasm.plist_from_xml(pointer, length, output));
      const node = this.view().getUint32(output, true);
      try {
        if (error || !node) {
          throw new Error(xml ? 'Failed to convert binary to XML' : 'Failed to convert XML to binary');
        }
        return this.write(node, xml);
      } finally {
        if (node) this.wasm.plist_free(node);
      }
    });
  }

  async binaryToXml(input: Buffer): Promise<string> {
    return (await this.convert(input, true)).toString('utf8');
  }

  xmlToBinary(input: string | Buffer): Promise<Buffer> {
    return this.convert(typeof input === 'string' ? Buffer.from(input) : input, false);
  }
}

const plist = new LibPlistWASI();

export default plist;
export { plist };

export const parse = (buffer: Buffer) => plist.parse(buffer);
export const parseFile = (filePath: string) => plist.parseFile(filePath);
export const toXml = (obj: PlistValue) => plist.toXml(obj);
export const toBinary = (obj: PlistValue): Promise<Buffer> => plist.toBinary(obj);
export const binaryToXml = (binaryData: Buffer) => plist.binaryToXml(binaryData);
export const xmlToBinary = (xmlData: string | Buffer): Promise<Buffer> => plist.xmlToBinary(xmlData);
