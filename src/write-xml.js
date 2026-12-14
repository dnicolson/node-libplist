'use strict';

const { types } = require('node:util');
const { UNSUPPORTED, checkArray, checkBuffer, dateMilliseconds, ownData, uidKeys } = require('./values');

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
  '<plist version="1.0">\n';
const isoString = Date.prototype.toISOString;
const utcYear = Date.prototype.getUTCFullYear;
const utcMonth = Date.prototype.getUTCMonth;
const utcDate = Date.prototype.getUTCDate;
const twoDigits = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));

const utcMinutes = Array.from({ length: 1440 });

function formatDate(value, milliseconds) {
  const toISOString = Date.prototype.toISOString;
  if (toISOString !== isoString) {
    const text = toISOString.call(value);
    if (text.charCodeAt(4) !== 45 || milliseconds < -30610224000000) throw UNSUPPORTED;
    return text.slice(0, 19) + 'Z';
  }

  const year = utcYear.call(value);
  if (year < 1000 || year > 9999) throw UNSUPPORTED;
  const remainder = (milliseconds / 1000) % 86400;
  const secondsSinceMidnight = remainder < 0 ? remainder + 86400 : remainder;
  const minute = Math.floor(secondsSinceMidnight / 60);
  const hourMinute = utcMinutes[minute] ??= `${twoDigits[Math.floor(minute / 60)]}:${twoDigits[minute % 60]}`;

  return `${year}-${twoDigits[utcMonth.call(value) + 1]}-${twoDigits[utcDate.call(value)]}` +
    `T${hourMinute}:${twoDigits[secondsSinceMidnight % 60]}Z`;
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const specialText = /[&<>\uD800-\uDFFF]/u;
const escapeCharacter = char => ESCAPES[char];
const escape = text => {
  if (!specialText.test(text)) return text;
  if (/[\uD800-\uDFFF]/u.test(text)) throw UNSUPPORTED;
  return text.replace(/[&<>]/g, escapeCharacter);
};
const indents = Array.from({ length: 64 }, (_, depth) => '\t'.repeat(depth));
const depthTags = indents.map(indent => ({
  textOpen: indent + '<string>',
  textEmpty: indent + '<string/>\n',
  booleanTrue: indent + '<true/>\n',
  booleanFalse: indent + '<false/>\n',
  integerOpen: indent + '<integer>',
  dateOpen: indent + '<date>',
  dataOpen: indent + '<data>\n',
  dataClose: indent + '</data>\n',
  arrayOpen: indent + '<array>\n',
  arrayClose: indent + '</array>\n',
  arrayEmpty: indent + '<array/>\n',
  dictOpen: indent + '<dict>\n',
  dictClose: indent + '</dict>\n',
  dictEmpty: indent + '<dict/>\n',
}));
const lineIndents = indents.slice(0, 9);
const lineWidths = lineIndents.map((_, depth) => 76 - depth * 8);

function writeXml(value, encodeWrappedBase64) {
  try {
    return encodeXml(value, encodeWrappedBase64);
  } catch (error) {
    if (error === UNSUPPORTED) return undefined;
    throw error;
  }
}

function encodeXml(value, encodeWrappedBase64) {
  let output = XML_HEADER;
  const keysByDepth = [];
  const ancestors = [];

  function append(value, depth) {
    const tags = depthTags[depth];
    if (tags === undefined) throw UNSUPPORTED;
    if (typeof value === 'string') {
      output += value ? `${tags.textOpen}${escape(value)}</string>\n` : tags.textEmpty;
    } else if (typeof value === 'boolean') {
      output += value ? tags.booleanTrue : tags.booleanFalse;
    } else if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
      output += `${tags.integerOpen}${value}</integer>\n`;
    } else if (value && typeof value === 'object') {
      if (types.isProxy(value)) throw UNSUPPORTED;
      appendObject(value, depth, tags);
    } else {
      throw UNSUPPORTED;
    }
  }

  function appendObject(value, depth, tags) {
    if (types.isDate(value)) {
      const ms = dateMilliseconds(value);
      if (ms % 1000 !== 0 || !Number.isFinite(ms)) throw UNSUPPORTED;
      output += `${tags.dateOpen}${formatDate(value, ms)}</date>\n`;
    } else if (ArrayBuffer.isView(value) && Buffer.isBuffer(value)) {
      checkBuffer(value);
      output += tags.dataOpen;
      const wrapDepth = Math.min(depth, 8);
      const wrapped = value.length >= 192 && encodeWrappedBase64?.(value, wrapDepth);
      if (typeof wrapped === 'string') {
        output += wrapped;
      } else {
        const b64 = value.toString('base64');
        const width = lineWidths[wrapDepth];
        const lineIndent = lineIndents[wrapDepth];
        for (let i = 0; i < b64.length; i += width) {
          output += `${lineIndent}${b64.slice(i, i + width)}\n`;
        }
      }
      output += tags.dataClose;
    } else {
      if (ancestors.includes(value)) throw UNSUPPORTED;
      ancestors.push(value);
      const proto = Object.getPrototypeOf(value);
      if (proto === Array.prototype && Array.isArray(value)) {
        checkArray(value);
        if (value.length) {
          output += tags.arrayOpen;
          for (let i = 0; i < value.length; i++) append(ownData(value, i), depth + 1);
          output += tags.arrayClose;
        } else {
          output += tags.arrayEmpty;
        }
      } else {
        if (proto !== Object.prototype && proto !== null) throw UNSUPPORTED;
        const names = Object.keys(value);
        let count = 0;
        let last;
        const childIndent = indents[depth + 1];
        const keys = keysByDepth[depth] ??= new Map();
        for (const key of names) {
          const element = ownData(value, key);
          if (element === undefined) continue;
          if (count === 0) output += tags.dictOpen;
          count++;
          last = key;
          let tag = keys.get(key);
          if (tag === undefined) {
            if (key.includes('\0')) throw UNSUPPORTED;
            tag = key ? `${childIndent}<key>${escape(key)}</key>\n` : childIndent + '<key/>\n';
            keys.set(key, tag);
          }
          output += tag;
          append(element, depth + 1);
        }
        if (count === 1 && uidKeys.has(last)) throw UNSUPPORTED;
        output += count ? tags.dictClose : tags.dictEmpty;
      }
      ancestors.pop();
    }
  }

  append(value, 0);
  return output + '</plist>\n';
}

module.exports = { writeXml };
