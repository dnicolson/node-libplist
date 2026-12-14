import * as fs from 'fs';
import * as path from 'path';
import { tryParseBinary } from './binary';
import type { PlistObject } from './index';
import plist, {
  binaryToOpenStep, binaryToXml, openStepToBinary, openStepToXml, parse, parseFile, parseOpenStep,
  toBinary, toOpenStep, toXml, xmlToBinary, xmlToOpenStep,
} from './index';

describe('libplist-wasm', () => {
  describe('parse', () => {
    it('should parse a simple XML plist buffer', async () => {
      const xmlPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>name</key>
  <string>Test</string>
  <key>version</key>
  <integer>1</integer>
  <key>enabled</key>
  <true/>
</dict>
</plist>`;
      
      const buffer = Buffer.from(xmlPlist);
      const result = await parse(buffer);
      const obj = result as any;
      
      expect(obj).toBeDefined();
      expect(typeof obj).toBe('object');
      expect(obj.name).toBe('Test');
      expect(obj.version).toBe(1);
      expect(obj.enabled).toBe(true);
    });

    it('should handle empty buffer', async () => {
      const buffer = Buffer.from('');
      
      await expect(parse(buffer)).rejects.toThrow();
    });

    it('should handle invalid plist data', async () => {
      const buffer = Buffer.from('invalid plist data');
      
      await expect(parse(buffer)).rejects.toThrow();
    });
  });

  describe('parseFile', () => {
    it('should parse a plist from file', async () => {
      // Create a temporary plist file
      const tempFile = path.join(__dirname, 'temp-test.plist');
      const xmlPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>testKey</key>
  <string>testValue</string>
</dict>
</plist>`;
      
      fs.writeFileSync(tempFile, xmlPlist);
      
      try {
        const result = await parseFile(tempFile);
        const obj = result as any;
        expect(obj).toBeDefined();
        expect(typeof obj).toBe('object');
      } finally {
        // Clean up
        if (fs.existsSync(tempFile)) {
          fs.unlinkSync(tempFile);
        }
      }
    });

    it('should throw error for non-existent file', async () => {
      await expect(parseFile('/non/existent/file.plist')).rejects.toThrow();
    });
  });

  describe('toXml', () => {
    it('should convert a simple object to XML', async () => {
      const obj = {
        name: 'Test',
        version: 1,
        enabled: true
      };
      
      const xml = await toXml(obj);
      
      expect(xml).toBeDefined();
      expect(typeof xml).toBe('string');
      expect(xml).toContain('<?xml');
      expect(xml).toContain('plist');
      expect(xml).toContain('<key>name</key>');
      expect(xml).toContain('<integer>1</integer>');
    });

    it('should handle nested objects', async () => {
      const obj = {
        name: 'Test',
        nested: {
          key: 'value'
        }
      };
      
      const xml = await toXml(obj);
      
      expect(xml).toBeDefined();
      expect(typeof xml).toBe('string');
    });

    it('should handle arrays', async () => {
      const obj = {
        items: ['item1', 'item2', 'item3']
      };
      
      const xml = await toXml(obj);
      
      expect(xml).toBeDefined();
      expect(typeof xml).toBe('string');
    });

    it('should preserve integer vs real types', async () => {
      const obj = {
        intVal: 42,      // Should be <integer>
        floatVal: 3.14   // Should be <real>
      };
      
      const xml = await toXml(obj);
      
      expect(xml).toBeDefined();
      expect(typeof xml).toBe('string');
      expect(xml).toContain('<integer>42</integer>');
      expect(xml).toMatch(/<real>3\.14[0-9]*<\/real>/);
    });
  });

  describe('toBinary', () => {
    it('should convert a simple object to binary plist', async () => {
      const obj = {
        name: 'Test',
        version: 1
      };
      
      const buffer = await toBinary(obj);
      
      expect(buffer).toBeDefined();
      expect(Buffer.isBuffer(buffer)).toBe(true);
      expect(buffer.length).toBeGreaterThan(0);
    });

    it('should create valid binary plist header', async () => {
      const obj = { test: 'value' };
      
      const buffer = await toBinary(obj);
      
      // Binary plists start with 'bplist'
      const header = buffer.toString('utf8', 0, 6);
      expect(header).toBe('bplist');
    });

    it('should handle complex objects', async () => {
      const obj = {
        name: 'Complex',
        nested: {
          array: [1, 2, 3],
          bool: true
        },
        number: 42.5
      };
      
      const buffer = await toBinary(obj);
      
      expect(buffer).toBeDefined();
      expect(Buffer.isBuffer(buffer)).toBe(true);
    });
  });

  describe('xmlToBinary', () => {
    it('should convert XML plist to binary format', async () => {
      const xmlPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>name</key>
  <string>Test</string>
  <key>version</key>
  <integer>1</integer>
</dict>
</plist>`;
      
      const buffer = await xmlToBinary(xmlPlist);
      
      expect(buffer).toBeDefined();
      expect(Buffer.isBuffer(buffer)).toBe(true);
      expect(buffer.length).toBeGreaterThan(0);
      
      // Binary plists start with 'bplist'
      const header = buffer.toString('utf8', 0, 6);
      expect(header).toBe('bplist');
    });

    it('should accept XML as Buffer', async () => {
      const xmlPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>test</key>
  <string>value</string>
</dict>
</plist>`;
      
      const buffer = await xmlToBinary(Buffer.from(xmlPlist));
      
      expect(buffer).toBeDefined();
      expect(Buffer.isBuffer(buffer)).toBe(true);
      expect(buffer.toString('utf8', 0, 6)).toBe('bplist');
    });

    it('should throw error for invalid XML', async () => {
      await expect(xmlToBinary('invalid xml data')).rejects.toThrow();
    });
  });

  describe('binaryToXml', () => {
    it('should convert binary plist to XML format', async () => {
      // First create a binary plist
      const obj = {
        name: 'Test',
        version: 2,
        enabled: false
      };
      
      const binary = await toBinary(obj);
      const xml = await binaryToXml(binary);
      
      expect(xml).toBeDefined();
      expect(typeof xml).toBe('string');
      expect(xml).toContain('<?xml');
      expect(xml).toContain('plist');
      expect(xml).toContain('<key>name</key>');
      expect(xml).toContain('<string>Test</string>');
      expect(xml).toContain('<integer>2</integer>');
      expect(xml).toContain('<false/>');
    });

    it('should handle complex binary plists', async () => {
      const obj = {
        nested: {
          array: [1, 2, 3],
          dict: { key: 'value' }
        }
      };
      
      const binary = await toBinary(obj);
      const xml = await binaryToXml(binary);
      
      expect(xml).toBeDefined();
      expect(typeof xml).toBe('string');
      expect(xml).toContain('<array>');
      expect(xml).toContain('<dict>');
    });

    it('should throw error for invalid binary data', async () => {
      const invalidBinary = Buffer.from('not a binary plist');
      
      await expect(binaryToXml(invalidBinary)).rejects.toThrow();
    });
  });

  describe('round-trip conversion', () => {
    it('should convert object to XML and back preserving types', async () => {
      const original = {
        name: 'Test',
        intValue: 42,      // Integer
        realValue: 3.14,   // Real
        enabled: true
      };
      
      const xml = await toXml(original);
      const buffer = Buffer.from(xml);
      const parsed = await parse(buffer);
      const pobj = parsed as any;
      
      expect(pobj).toBeDefined();
      expect(pobj.name).toBe('Test');
      expect(pobj.intValue).toBe(42);
      expect(pobj.realValue).toBeCloseTo(3.14);
      expect(pobj.enabled).toBe(true);
    });

    it('should convert object to binary and back preserving types', async () => {
      const original = {
        name: 'Test',
        intValue: 123,
        realValue: 9.99
      };
      
      const binary = await toBinary(original);
      const parsed = await parse(binary);
      const pobj = parsed as any;
      
      expect(pobj).toBeDefined();
      expect(pobj.name).toBe('Test');
      expect(pobj.intValue).toBe(123);
      expect(pobj.realValue).toBeCloseTo(9.99);
    });

    it('should convert XML to binary to XML preserving data', async () => {
      const originalXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>testKey</key>
  <string>testValue</string>
  <key>number</key>
  <integer>42</integer>
</dict>
</plist>`;
      
      const binary = await xmlToBinary(originalXml);
      const resultXml = await binaryToXml(binary);
      
      expect(resultXml).toBeDefined();
      expect(resultXml).toContain('<key>testKey</key>');
      expect(resultXml).toContain('<string>testValue</string>');
      expect(resultXml).toContain('<integer>42</integer>');
    });

    it('should convert binary to XML to binary preserving data', async () => {
      const obj = { test: 'value', num: 123 };
      const originalBinary = await toBinary(obj);
      
      const xml = await binaryToXml(originalBinary);
      const resultBinary = await xmlToBinary(xml);
      
      // Parse both to compare content
      const originalParsed = await parse(originalBinary);
      const resultParsed = await parse(resultBinary);
      
      expect(resultParsed).toEqual(originalParsed);
    });
  });
});

describe('typed plist values', () => {
  it('round-trips reals, wide integers, dates, and UIDs through XML and binary', async () => {
    const value: PlistObject = {
      reals: [NaN, Infinity, -Infinity],
      integer: 18446744073709551615n,
      date: new Date('0000-12-30T00:00:00.000Z'),
      uid: { 'CF$UID': 4294967295 },
      ordinary: [{ 'CF$UID': true }, { 'CF$UID': 'value' }, { 'CF$UID': 1, extra: true }],
    };
    const expected = { ...value, uid: { UID: 4294967295 } };

    expect(await parse(await toBinary(value))).toEqual(expected);
    expect(await parse(Buffer.from(await toXml(value)))).toEqual(expected);
  });

  it('keeps UID-shaped dictionaries outside the binary UID range', async () => {
    const value = { 'CF$UID': 4294967296 };
    expect(await parse(await toBinary(value))).toEqual(value);
  });

  it('keeps embedded NUL bytes in binary string output', async () => {
    const binary = await toBinary({ value: 'a\0b' });
    expect(binary.includes(Buffer.from([0x61, 0x00, 0x62]))).toBe(true);
  });

  it('writes only the visible bytes of ArrayBuffer views', async () => {
    const buffer = new Uint8Array([9, 0, 1, 2, 3, 9]).buffer;
    for (const value of [
      buffer.slice(1, 5),
      new Uint8Array(buffer, 1, 4),
      new DataView(buffer, 1, 4),
    ]) {
          expect(await parse(await toBinary(value))).toEqual(Buffer.from([0, 1, 2, 3]));
    }
  });

  it('preserves dictionary prototypes, UTF-8 keys, empty containers, and signed integers', async () => {
    const key = '🐙'.repeat(200);
    const value = {
      ['__proto__']: { own: true },
      [key]: 'é'.repeat(255),
      empty: [{}, [], Buffer.alloc(0)],
      integers: [Number.MIN_SAFE_INTEGER, -9007199254740992n, -9223372036854775808n],
    };

    for (const bytes of [await toBinary(value), Buffer.from(await toXml(value))]) {
      const parsed = await parse(bytes);
      expect(parsed).toStrictEqual(value);
      expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    }
  });

  it('keeps parsed data and binary output valid after later writes grow Wasm memory', async () => {
    const original = Buffer.from([1, 2, 3]);
    const binary = await toBinary(original);
    const parsed = await parse(binary);

    await toBinary(Buffer.alloc(8 * 1024 * 1024, 4));

    expect(parsed).toEqual(original);
    expect(await parse(binary)).toEqual(original);
  });

  it('decodes large XML data with wrapped lines and whitespace inside a quartet', async () => {
    const original = Buffer.alloc(8192, 0xa5);
    const base64 = original.toString('base64');
    const lines = base64.match(/.{1,68}/g)!.join('\n\t');
    const splitQuartet = base64.slice(0, 8001) + ' \t\n' + base64.slice(8001);

    for (const encoded of [lines, splitQuartet]) {
      expect(await parse(Buffer.from(`<plist><data>${encoded}</data></plist>`))).toEqual(original);
    }
  });

  it('encodes XML data across SIMD block, line, and padding boundaries', async () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
    for (const length of [15, 16, 17, 50, 51, 52, 56, 57, 58, 255, 256]) {
      const data = bytes.subarray(0, length);
      const xml = await toXml(data);
      const base64 = xml.match(/<data>([\s\S]*?)<\/data>/)?.[1].replace(/\s/g, '');
      expect(base64).toBe(data.toString('base64'));
    }
  });
});

describe('OpenStep plists', () => {
  const source = '/* config */ { title = "Sample app"; items = (one, 42); data = <de ad be ef>; }';
  const value = { title: 'Sample app', items: ['one', '42'], data: Buffer.from('deadbeef', 'hex') };

  it('auto-detects OpenStep collections and parses scalar roots explicitly', async () => {
    expect(await parse(Buffer.from(source))).toEqual(value);
    expect(await parse(Buffer.from('(one, two)'))).toEqual(['one', 'two']);
    expect(await parseOpenStep('"Sample app"')).toBe('Sample app');
    expect(await plist.parseOpenStep(Buffer.from('<de ad>'))).toEqual(Buffer.from('dead', 'hex'));
  });

  it('writes OpenStep and converts it directly to and from XML and binary', async () => {
    expect(await parseOpenStep(await toOpenStep(value))).toEqual(value);
    const xml = await openStepToXml(source);
    const binary = await openStepToBinary(Buffer.from(source));
    expect(await parse(Buffer.from(xml))).toEqual(value);
    expect(await parse(binary)).toEqual(value);
    expect(await parseOpenStep(await xmlToOpenStep(xml))).toEqual(value);
    expect(await parseOpenStep(await binaryToOpenStep(binary))).toEqual(value);
  });

  it('round-trips empty strings and escaped characters in keys and values', async () => {
    const escaped = { '': '', 'café "quotes"': ['C:\\new\\', '\u0001\t\n', '🦑'] };
    expect(await parseOpenStep(await toOpenStep(''))).toBe('');
    expect(await parseOpenStep(await toOpenStep(escaped))).toEqual(escaped);
    expect(await parseOpenStep(await toOpenStep([42, 3.14]))).toEqual(['42', '3.14']);
  });

  it('rejects malformed collections and unsupported OpenStep types', async () => {
    await expect(parseOpenStep('{ items = (one, two; }')).rejects.toThrow('Failed to parse OpenStep plist');
    await expect(toOpenStep({ enabled: true })).rejects.toThrow('Failed to convert to OpenStep');
    await expect(toOpenStep({ UID: 7 })).rejects.toThrow('Failed to convert to OpenStep');
    await expect(binaryToOpenStep(await toBinary(null))).rejects.toThrow('Failed to convert to OpenStep');
  });
});

describe('direct binary parsing', () => {
  function binary(objects: number[], offsets: number[], offsetWidth: number): Buffer {
    const header = Buffer.from('bplist00');
    const table = Buffer.alloc(offsets.length * offsetWidth);
    for (const [index, offset] of offsets.entries()) {
      table.writeUIntBE(offset, index * offsetWidth, offsetWidth);
    }
    const trailer = Buffer.alloc(32);
    trailer[6] = offsetWidth;
    trailer[7] = 1;
    trailer.writeUInt32BE(offsets.length, 12);
    trailer.writeUInt32BE(header.length + objects.length, 28);
    return Buffer.concat([header, Buffer.from(objects), table, trailer]);
  }

  it('creates independent objects, dates, and buffers for each mutable reference', async () => {
    const encoded = binary([
      0xa2, 1, 1,
      0xd2, 2, 4, 3, 5,
      0x55, ...Buffer.from('bytes'),
      0x42, 7, 42,
      0x54, ...Buffer.from('date'),
      0x33, 0, 0, 0, 0, 0, 0, 0, 0,
    ], [8, 11, 16, 22, 25, 30], 1);
    const input = Buffer.concat([Buffer.alloc(3), encoded, Buffer.alloc(2)]).subarray(3, -2);
    const expected = { bytes: Buffer.from([7, 42]), date: new Date('2001-01-01T00:00:00Z') };

    expect(tryParseBinary(input)).toEqual([expected, expected]);
    const [first, second] = await parse(input) as (typeof expected)[];
    expect(first).not.toBe(second);
    first.bytes[0] = 0;
    first.date.setTime(0);
    expect(second).toEqual(expected);
    expect(input).toEqual(encoded);
  });

  it('falls back to libplist for other offset widths', async () => {
    const encoded = binary([0x09], [8], 3);
    expect(tryParseBinary(encoded)).toBeUndefined();
    expect(await parse(encoded)).toBe(true);
  });

  it('rejects cyclic references', async () => {
    const encoded = binary([0xa1, 0], [8], 1);
    expect(tryParseBinary(encoded)).toBeUndefined();
    await expect(parse(encoded)).rejects.toThrow('Failed to parse plist');
  });
});
