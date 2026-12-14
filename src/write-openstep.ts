import { types } from 'util';
import type { PlistValue } from './index';

function quote(value: string): string {
  const escaped = value.replace(/["\\\x00-\x1f]/g, (character) => {
    if (character === '"') return '\\"';
    return '\\U' + character.charCodeAt(0).toString(16).padStart(4, '0');
  });
  return `"${escaped}"`;
}

function writeValue(value: PlistValue, indent: string): string {
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'number' || typeof value === 'bigint') {
    return quote(Object.is(value, -0) ? '-0' : String(value));
  }
  if (Buffer.isBuffer(value)) return `<${value.toString('hex')}>`;
  if (value === null || typeof value === 'boolean' || types.isDate(value)) {
    throw new Error('Failed to convert to OpenStep');
  }

  const childIndent = indent + '  ';
  if (Array.isArray(value)) {
    if (value.length === 0) return '()';
    const items = value.map((item) => childIndent + writeValue(item, childIndent));
    return `(\n${items.join(',\n')}\n${indent})`;
  }

  const entries = Object.entries(value);
  if (entries.length === 0) return '{}';
  const items = entries.map(([key, item]) => `${childIndent}${quote(key)} = ${writeValue(item, childIndent)};`);
  return `{\n${items.join('\n')}\n${indent}}`;
}

export function writeOpenStep(value: PlistValue): string {
  return writeValue(value, '') + '\n';
}
