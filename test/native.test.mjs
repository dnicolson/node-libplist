import assert from 'node:assert/strict';
import { test } from 'node:test';

import library from '../dist/index.js';
import native from '../dist/native.js';
import binaryWriter from '../dist/write-binary.js';
import xmlWriter from '../dist/write-xml.js';

const { plist, parse, toBinary, toXml } = library;
const { addon } = native;
const { parseStreaming, parseSmallBinary, encodeWrappedBase64 } = addon ?? {};
const { writeBinary } = binaryWriter;
const { writeXml } = xmlWriter;

await plist.init();
const wasmXml = value => plist.encode(value, 'XML', bytes => bytes.toString('utf8'));
const wasmBinary = value => plist.encode(value, 'binary', bytes => Buffer.from(bytes));

test('parses canonical XML into owned data and ordinary dictionaries', async () => {
  const shape = {
    ['__proto__']: { own: true },
    item: ['fruit & vegetables <fresh>', -184, 9007199254740991, true, 'café 🦑'],
    date: new Date('2000-02-29T23:59:58Z'),
    data: Buffer.alloc(8192, 0x7d),
  };
  const xml = Buffer.from(wasmXml(shape));

  if (parseStreaming) assert.deepEqual(parseStreaming(xml), shape);
  const result = await parse(xml);
  assert.deepEqual(result, shape);
  result.data.fill(0);
  assert.deepEqual(await parse(xml), Object.hasOwn(shape, 'CF$UID') ? { UID: 42 } : shape);
});

test('decodes long XML data with wrapped lines and preserves the payload', async () => {
  for (const length of [8190, 8191, 8192]) {
    const data = Buffer.from(Array.from({ length }, (_, index) => index % 251));
    const xml = wasmXml(data);
    const crlf = xml.replace(/<data>[\s\S]*?<\/data>/, section => section.replaceAll('\n', '\r\n'));
    for (const source of [xml, crlf]) {
      const input = Buffer.from(source);
      assert.ok((await parse(input)).equals(data));
      assert.ok((await parse(await plist.xmlToBinary(input))).equals(data));
    }
    const splitQuartet = xml.replace(/(<data>\n)([a-z0-9+\/])/i, '$1$2 ');
    assert.notEqual(splitQuartet, xml);
    const splitInput = Buffer.from(splitQuartet);
    assert.ok((await parse(splitInput)).equals(data));
    assert.ok((await parse(await plist.xmlToBinary(splitInput))).equals(data));
  }
});

test('parses small binary dictionaries into independently owned values', {
  skip: !parseSmallBinary,
}, async () => {
  const data = Buffer.alloc(256, 0x7d);
  const shape = {
    Status: { result: 0, message: 'Success' },
    ['__proto__']: 'own',
    first: data,
    second: data,
    date: new Date('1969-12-31T23:59:59.999Z'),
  };
  const input = wasmBinary(shape);
  assert.deepEqual(parseSmallBinary(input), shape);
  const result = await parse(input);
  assert.deepEqual(result, shape);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  result.first.fill(0);
  assert.ok(result.second.equals(data));
  assert.deepEqual(await parse(input), shape);

  const uncommon = wasmBinary({ list: [1, 2], uid: { UID: 7 } });
  assert.equal(parseSmallBinary(uncommon), undefined);
  assert.deepEqual(await parse(uncommon), { list: [1, 2], uid: { UID: 7 } });
});

test('parses large binary dictionaries with inherited names as own properties', async () => {
  const shape = {
    devices: Array.from({ length: 150 }, (_, serial) => ({
      serial,
      ['__proto__']: { serial },
      constructor: serial,
      toString: serial,
    })),
  };
  const result = await parse(wasmBinary(shape));
  assert.deepEqual(result, shape);
  assert.equal(Object.getPrototypeOf(result.devices[0]), Object.prototype);
  assert.equal(Object.hasOwn(result.devices[0], '__proto__'), true);
});

test('preserves XML dictionary keys when creating objects in one call', { skip: !parseStreaming }, async () => {
  const shape = {
    ['__proto__']: 1,
    constructor: 2,
    first: 3,
    other: 4,
    wide: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`key${i}`, i])),
  };
  const xml = (wasmXml(shape)).replace('<key>other</key>', '<key>first</key>');
  const actual = parseStreaming(Buffer.from(xml));
  const { other, ...expected } = shape;
  expected.first = other;
  assert.deepEqual(actual, expected);
  assert.equal(Object.getPrototypeOf(actual), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(actual, '__proto__'), {
    value: 1, writable: true, enumerable: true, configurable: true,
  });
});

test('defers XML forms outside the native reader', async () => {
  for (const shape of [{ ratio: 1.5 }, { 'CF$UID': 42 }, { 'x&y': 'value' }]) {
    const xml = Buffer.from(wasmXml(shape));
    if (parseStreaming) assert.equal(parseStreaming(xml), undefined);
    assert.deepEqual(await parse(xml), Object.hasOwn(shape, 'CF$UID') ? { UID: 42 } : shape);
  }
  const emptyKey = Buffer.from(wasmXml({ '': 'value' }));
  if (parseStreaming) assert.equal(parseStreaming(emptyKey), undefined);
  await assert.rejects(parse(emptyKey), /Failed to parse plist/);
});

test('produces the same XML and binary bytes for ordinary typed values', async () => {
  const data = Buffer.alloc(8194, 0x7d).subarray(1, -1);
  const shape = {
    values: ['a & b', 'é 🦑', '', true, -184, 9007199254740991, Buffer.alloc(0), data.subarray(5, 517), data],
    date: new Date('2026-03-15T12:15:12Z'),
    ignored: undefined,
  };
  assert.equal(writeXml(shape), wasmXml(shape));
  assert.equal(await toXml(shape), wasmXml(shape));
  assert.ok(writeBinary(shape)?.equals(wasmBinary(shape)));
  assert.deepEqual(await parse(await toBinary(shape)), await parse(wasmBinary(shape)));
});

test('writes UTC dates across day, leap year, and year boundaries', async () => {
  const dates = [
    '1000-01-01T00:00:00Z',
    '1900-03-01T00:00:00Z',
    '1969-12-31T23:59:59Z',
    '1970-01-01T00:00:00Z',
    '2000-02-29T12:34:56Z',
    '2000-02-29T12:34:57Z',
    '2000-03-01T12:35:00Z',
    '9999-12-31T23:59:59Z',
  ].map(text => new Date(text));
  assert.equal(writeXml(dates), wasmXml(dates));

  for (const text of ['0999-12-31T23:59:59Z', '+010000-01-01T00:00:00Z', '2026-03-15T12:15:12.123Z']) {
    assert.equal(writeXml(new Date(text)), undefined);
  }
  assert.equal(writeXml(new Date(NaN)), undefined);
});

test('preserves base64 wrapping and padding through the native writer', {
  skip: !encodeWrappedBase64,
}, () => {
  const data = Buffer.from(Array.from({ length: 8200 }, (_, index) => index % 251));
  for (let depth = 0; depth <= 8; depth++) {
    const width = 76 - depth * 8;
    const indent = '\t'.repeat(depth);
    for (const length of [1, 2, 3, 23, 24, 25, 47, 48, 49, 50, 51, 52, 191, 192, 193,
      1400, 1536, 1600, 4095, 4096, 4097, data.length]) {
      const input = data.subarray(0, length);
      const base64 = input.toString('base64');
      let expected = '';
      for (let i = 0; i < base64.length; i += width) {
        expected += `${indent}${base64.slice(i, i + width)}\n`;
      }
      assert.equal(encodeWrappedBase64(input, depth), expected);
    }
  }
  const sample = encodeWrappedBase64(data, 1);
  const copy = Buffer.from(sample);
  data.fill(0);
  assert.ok(Buffer.from(sample).equals(copy));
});

test('wraps Base64 in WebAssembly with the same output as the XML writer', () => {
  const data = Buffer.from(Array.from({ length: 8200 }, (_, index) => index % 251));
  for (let depth = 0; depth <= 8; depth++) {
    const width = 76 - depth * 8;
    const indent = '\t'.repeat(depth);
    for (const length of [1, 2, 3, 11, 12, 13, 47, 48, 49, 50, 51, 52, 4095, 4096, 4097, data.length]) {
      const input = data.subarray(0, length);
      const base64 = input.toString('base64');
      let expected = '';
      for (let i = 0; i < base64.length; i += width) {
        expected += `${indent}${base64.slice(i, i + width)}\n`;
      }
      assert.equal(plist.encodeWrappedBase64InWasm(input, depth), expected);
    }
  }
});

test('falls back without evaluating accessors twice', async () => {
  let calls = 0;
  const shape = {
    get value() {
      calls++;
      return 42;
    },
  };
  assert.match(await toXml(shape), /<integer>42<\/integer>/);
  assert.equal(calls, 1);
  assert.deepEqual(await parse(await toBinary(shape)), { value: 42 });
  assert.equal(calls, 2);
});

test('defers lone surrogates in XML strings and keys', async () => {
  for (const shape of [{ text: 'a&\ud800' }, { ['\udc00']: 'value' }]) {
    assert.equal(writeXml(shape), undefined);
    assert.equal(await toXml(shape), wasmXml(shape));
  }
});

test('defers less common value types to the original writers', async () => {
  const shape = { real: 1.5, wide: 2n ** 63n, uid: { 'CF$UID': 7 } };
  assert.equal(writeXml(shape), undefined);
  assert.equal(writeBinary(shape), undefined);
  assert.equal(await toXml(shape), wasmXml(shape));
  assert.deepEqual(await toBinary(shape), wasmBinary(shape));
});
