import { WASI } from 'wasi';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { types } from 'util';
import { tryParseBinary } from './binary';
import { addon, tryParseNative } from './native';
import { writeBinary } from './write-binary';
import { writeOpenStep } from './write-openstep';
import { writeXml } from './write-xml';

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
  plist_from_openstep(bytes: number, length: number, node: number): number;
  plist_to_xml(node: number, output: number, length: number): number;
  plist_to_bin(node: number, output: number, length: number): number;
  plist_tree_layout(): number;
  plist_base64_wrapped?(output: number, input: number, length: number, depth: number): number;
  plist_new_null(): number;
  plist_new_bool(value: number): number;
  plist_new_int(value: bigint): number;
  plist_new_uint(value: bigint): number;
  plist_new_real(value: number): number;
  plist_string_from_bytes(value: number, length: number): number;
  plist_new_data_buffer(length: number, bytes: number): number;
  plist_new_uid(value: bigint): number;
  plist_date_from_unix(seconds: number): number;
  plist_new_array(): number;
  plist_new_dict(): number;
  plist_array_append_item(array: number, value: number): void;
  plist_dict_set_item(dict: number, key: number, value: number): void;
  plist_get_parent(node: number): number;
};

type TreeLayout = {
  data: number;
  next: number;
  children: number;
  begin: number;
  count: number;
  value: number;
  length: number;
  type: number;
};

const XML_FORMAT = 1;
const PLIST_EPOCH_SECONDS = 978307200;
const MIN_INT = -(1n << 63n);
const MAX_UINT = (1n << 64n) - 1n;
const MAX_UID = (1n << 32n) - 1n;
const MAX_WASM_LENGTH = 0xffffffff;
const STRING_SCRATCH_SIZE = 512;
const MAX_WRAPPED_DATA = 100 * 1024 * 1024;

const parsers = {
  XML: 'plist_from_xml',
  binary: 'plist_from_bin',
  OpenStep: 'plist_from_openstep',
} as const;

type Format = keyof typeof parsers;
type ReadMode = 'XML' | 'default' | 'OpenStep output';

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
  private layout!: TreeLayout;
  private memoryBytes?: Buffer;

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
    const offsets = this.wasm.plist_tree_layout();
    const view = this.view();
    this.layout = {
      data: view.getUint32(offsets, true),
      next: view.getUint32(offsets + 4, true),
      children: view.getUint32(offsets + 8, true),
      begin: view.getUint32(offsets + 12, true),
      count: view.getUint32(offsets + 16, true),
      value: view.getUint32(offsets + 20, true),
      length: view.getUint32(offsets + 24, true),
      type: view.getUint32(offsets + 28, true),
    };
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

  private bytes(): Buffer {
    const memory = this.wasm.memory.buffer;
    if (this.memoryBytes?.buffer !== memory) this.memoryBytes = Buffer.from(memory);
    return this.memoryBytes;
  }

  private withText<T>(text: string, scratch: number, use: (pointer: number, length: number) => T): T {
    if (text.length * 3 >= STRING_SCRATCH_SIZE) {
      return this.withBytes(Buffer.from(text + '\0'), (pointer, length) => use(pointer, length - 1));
    }
    const bytes = this.bytes();
    const length = bytes.write(text, scratch, STRING_SCRATCH_SIZE - 1, 'utf8');
    bytes[scratch + length] = 0;
    return use(scratch, length);
  }

  private readString(data: number, view: DataView, bytes: Buffer): string {
    const start = view.getUint32(data + this.layout.value, true);
    return bytes.toString('utf8', start, start + view.getUint32(data + this.layout.length, true));
  }

  private readNode(node: number, view: DataView, bytes: Buffer, mode: ReadMode): PlistValue {
    const { data: dataOffset, next, children, begin, count, value: valueOffset, length, type } = this.layout;
    const data = view.getUint32(node + dataOffset, true);
    const payload = data + valueOffset;
    switch (view.getUint32(data + type, true)) {
      case NodeType.Boolean:
        return view.getUint8(payload) === 1;
      case NodeType.Integer: {
        // libplist uses a length of 16 for integers with an unsigned high bit.
        const unsigned = view.getUint32(data + length, true) === 16;
        const high = unsigned ? view.getUint32(payload + 4, true) : view.getInt32(payload + 4, true);
        const number = high * 0x100000000 + view.getUint32(payload, true);
        if (Number.isSafeInteger(number)) return number;
        return unsigned ? view.getBigUint64(payload, true) : view.getBigInt64(payload, true);
      }
      case NodeType.Real:
        return view.getFloat64(payload, true);
      case NodeType.String:
      case NodeType.Key:
        return this.readString(data, view, bytes);
      case NodeType.Data: {
        const start = view.getUint32(payload, true);
        return Buffer.from(bytes.subarray(start, start + view.getUint32(data + length, true)));
      }
      case NodeType.Date:
        return new Date(Math.round((view.getFloat64(payload, true) + PLIST_EPOCH_SECONDS) * 1000));
      case NodeType.UID:
        if (mode === 'OpenStep output') throw new Error('Failed to convert to OpenStep');
        return { UID: jsInteger(view.getBigUint64(payload, true)) };
      case NodeType.Null:
        return null;
      case NodeType.Array: {
        const list = view.getUint32(node + children, true);
        const values: PlistArray = new Array(view.getUint32(node + count, true));
        let index = 0;
        for (let child = list ? view.getUint32(list + begin, true) : 0; child; child = view.getUint32(child + next, true)) {
          values[index++] = this.readNode(child, view, bytes, mode);
        }
        return values;
      }
      case NodeType.Dictionary: {
        const list = view.getUint32(node + children, true);
        const result: PlistObject = Object.create(null);
        let key = list ? view.getUint32(list + begin, true) : 0;
        while (key) {
          const value = view.getUint32(key + next, true);
          if (!value) throw new Error('Invalid plist dictionary');
          const name = this.readString(view.getUint32(key + dataOffset, true), view, bytes);
          result[name] = this.readNode(value, view, bytes, mode);
          key = view.getUint32(value + next, true);
        }
        if (mode === 'XML' && view.getUint32(node + count, true) === 2 && result.CF$UID !== undefined) {
          const uid = uidValue(result.CF$UID);
          if (uid !== undefined) return { UID: jsInteger(uid) };
        }
        return Object.setPrototypeOf(result, Object.prototype);
      }
      default:
        throw new Error('Unsupported plist node type');
    }
  }

  private newNode(value: PlistValue, ancestors: Set<object>, scratch: number): number {
    const wasm = this.wasm;
    if (value === null) return wasm.plist_new_null();
    if (typeof value === 'boolean') return wasm.plist_new_bool(Number(value));
    if (typeof value === 'string') {
      return this.withText(value, scratch, (pointer, length) => wasm.plist_string_from_bytes(pointer, length));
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
      if (bytes.byteLength > MAX_WASM_LENGTH) throw new RangeError('Plist data exceeds the Wasm address space');
      const node = wasm.plist_new_data_buffer(bytes.byteLength, scratch);
      if (!node) return 0;
      try {
        this.bytes().set(bytes, this.view().getUint32(scratch, true));
        return node;
      } catch (error) {
        wasm.plist_free(node);
        throw error;
      }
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
        const child = this.newNode(childValue, ancestors, scratch);
        if (!child) throw new Error('Failed to allocate plist node');
        try {
          if (array) {
            wasm.plist_array_append_item(node, child);
          } else {
            this.withText(key, scratch, (pointer) => wasm.plist_dict_set_item(node, pointer, child));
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

  private write<T>(node: number, format: Format, output: number, readOutput: (bytes: Buffer) => T): T {
    if (format === 'OpenStep') {
      const value = this.readNode(node, this.view(), this.bytes(), 'OpenStep output');
      return readOutput(Buffer.from(writeOpenStep(value)));
    }

    const wasm = this.wasm;
    this.view().setUint32(output, 0, true);
    const error = format === 'XML'
      ? wasm.plist_to_xml(node, output, output + 4)
      : wasm.plist_to_bin(node, output, output + 4);
    const view = this.view();
    const pointer = view.getUint32(output, true);
    try {
      if (error || !pointer) throw new Error(`Failed to convert to ${format}`);
      return readOutput(Buffer.from(wasm.memory.buffer, pointer, view.getUint32(output + 4, true)));
    } finally {
      if (pointer) wasm.free(pointer);
    }
  }

  async parse(buffer: Buffer): Promise<PlistValue> {
    await this.init();
    const native = tryParseNative(buffer);
    if (native !== undefined) return native;
    const binary = tryParseBinary(buffer);
    if (binary !== undefined) return binary;
    return this.withAllocation(8, (scratch) => {
      const node = this.withBytes(buffer, (pointer, length) => this.wasm.plist_parse_node(pointer, length, scratch));
      if (!node) throw new Error('Failed to parse plist');
      try {
        // The tree is read synchronously without calls that could grow Wasm memory.
        const view = this.view();
        const mode = view.getUint32(scratch, true) === XML_FORMAT ? 'XML' : 'default';
        return this.readNode(node, view, this.bytes(), mode);
      } finally {
        this.wasm.plist_free(node);
      }
    });
  }

  async parseFile(filePath: string): Promise<PlistValue> {
    return this.parse(await readFile(filePath));
  }

  async parseOpenStep(input: string | Buffer): Promise<PlistValue> {
    await this.init();
    return this.withParsedNode(input, 'OpenStep', 'Failed to parse OpenStep plist',
      (node) => this.readNode(node, this.view(), this.bytes(), 'default'));
  }

  private encode<T>(value: PlistValue, format: Format, readOutput: (bytes: Buffer) => T): T {
    return this.withAllocation(STRING_SCRATCH_SIZE, (scratch) => {
      const node = this.newNode(value, new Set(), scratch);
      if (!node) throw new Error('Failed to allocate plist node');
      try {
        return this.write(node, format, scratch, readOutput);
      } finally {
        this.wasm.plist_free(node);
      }
    });
  }

  private readonly encodeWrappedBase64InWasm = (value: Buffer, depth: number): string | undefined => {
    const encode = this.wasm.plist_base64_wrapped;
    const length = value.length;
    if (!encode || length === 0 || length > MAX_WRAPPED_DATA || depth < 0 || depth > 8) return undefined;
    const width = (76 - depth * 8) / 4 * 3;
    const size = Math.ceil(length / 3) * 4 + Math.ceil(length / width) * (depth + 1);
    const input = this.wasm.malloc(length + size);
    if (!input) return undefined;
    try {
      const output = input + length;
      const bytes = this.bytes();
      bytes.set(value, input);
      const written = encode(output, input, length, depth);
      return written === size ? bytes.toString('latin1', output, output + size) : undefined;
    } finally {
      this.wasm.free(input);
    }
  };

  async toXml(value: PlistValue): Promise<string> {
    await this.init();
    const encodeData = addon?.encodeWrappedBase64 ?? this.encodeWrappedBase64InWasm;
    return writeXml(value, encodeData) ?? this.encode(value, 'XML', (bytes) => bytes.toString('utf8'));
  }

  async toBinary(value: PlistValue): Promise<Buffer> {
    await this.init();
    return writeBinary(value) ?? this.encode(value, 'binary', (bytes) => Buffer.from(bytes));
  }

  async toOpenStep(value: PlistValue): Promise<string> {
    await this.init();
    return this.encode(value, 'OpenStep', (bytes) => bytes.toString('utf8'));
  }

  private withParsedNode<T>(
    input: string | Buffer,
    format: Format,
    message: string,
    use: (node: number, scratch: number) => T,
  ): T {
    const bytes = typeof input === 'string' ? Buffer.from(input) : input;
    const parse = this.wasm[parsers[format]];
    return this.withAllocation(8, (output) => {
      this.view().setUint32(output, 0, true);
      const error = this.withBytes(bytes, (pointer, length) => parse(pointer, length, output));
      const node = this.view().getUint32(output, true);
      try {
        if (error || !node) throw new Error(message);
        return use(node, output);
      } finally {
        if (node) this.wasm.plist_free(node);
      }
    });
  }

  private async convert<T>(
    input: string | Buffer,
    from: Format,
    to: Format,
    readOutput: (bytes: Buffer) => T,
  ): Promise<T> {
    await this.init();
    return this.withParsedNode(input, from, `Failed to convert ${from} to ${to}`,
      (node, scratch) => this.write(node, to, scratch, readOutput));
  }

  binaryToXml(input: Buffer): Promise<string> {
    return this.convert(input, 'binary', 'XML', (bytes) => bytes.toString('utf8'));
  }

  xmlToBinary(input: string | Buffer): Promise<Buffer> {
    return this.convert(input, 'XML', 'binary', (bytes) => Buffer.from(bytes));
  }

  openStepToXml(input: string | Buffer): Promise<string> {
    return this.convert(input, 'OpenStep', 'XML', (bytes) => bytes.toString('utf8'));
  }

  openStepToBinary(input: string | Buffer): Promise<Buffer> {
    return this.convert(input, 'OpenStep', 'binary', (bytes) => Buffer.from(bytes));
  }

  xmlToOpenStep(input: string | Buffer): Promise<string> {
    return this.convert(input, 'XML', 'OpenStep', (bytes) => bytes.toString('utf8'));
  }

  binaryToOpenStep(input: Buffer): Promise<string> {
    return this.convert(input, 'binary', 'OpenStep', (bytes) => bytes.toString('utf8'));
  }
}

const plist = new LibPlistWASI();

export default plist;
export { plist };

export const parse = (buffer: Buffer) => plist.parse(buffer);
export const parseFile = (filePath: string) => plist.parseFile(filePath);
export const parseOpenStep = (input: string | Buffer) => plist.parseOpenStep(input);
export const toXml = (obj: PlistValue) => plist.toXml(obj);
export const toBinary = (obj: PlistValue): Promise<Buffer> => plist.toBinary(obj);
export const toOpenStep = (obj: PlistValue) => plist.toOpenStep(obj);
export const binaryToXml = (binaryData: Buffer) => plist.binaryToXml(binaryData);
export const xmlToBinary = (xmlData: string | Buffer): Promise<Buffer> => plist.xmlToBinary(xmlData);
export const openStepToXml = (input: string | Buffer) => plist.openStepToXml(input);
export const openStepToBinary = (input: string | Buffer) => plist.openStepToBinary(input);
export const xmlToOpenStep = (input: string | Buffer) => plist.xmlToOpenStep(input);
export const binaryToOpenStep = (input: Buffer) => plist.binaryToOpenStep(input);
