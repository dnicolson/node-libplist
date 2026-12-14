'use strict';

const { types } = require('node:util');

const UNSUPPORTED = Symbol('unsupported plist value');
const uidKeys = new Set(['UID', 'CF$UID', '$uid']);
const arrayIterator = Array.prototype[Symbol.iterator];
const dateTime = Date.prototype.getTime;

function ownData(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw UNSUPPORTED;
  return descriptor.value;
}

function checkArray(value) {
  if (!Array.isArray(value) || Object.hasOwn(value, Symbol.iterator)
      || Array.prototype[Symbol.iterator] !== arrayIterator) {
    throw UNSUPPORTED;
  }
}

function checkBuffer(value) {
  if (!types.isTypedArray(value) || Object.getPrototypeOf(value) !== Buffer.prototype
      || Object.hasOwn(value, 'buffer') || Object.hasOwn(value, 'byteOffset') || Object.hasOwn(value, 'byteLength')
      || Object.hasOwn(value, 'length') || Object.hasOwn(value, 'toString') || types.isSharedArrayBuffer(value.buffer)) {
    throw UNSUPPORTED;
  }
}

function dateMilliseconds(value) {
  if (!types.isDate(value) || Object.getPrototypeOf(value) !== Date.prototype
      || Object.hasOwn(value, 'getTime') || Date.prototype.getTime !== dateTime) {
    throw UNSUPPORTED;
  }
  const milliseconds = dateTime.call(value);
  if (!Number.isFinite(milliseconds)) throw UNSUPPORTED;
  return milliseconds;
}

module.exports = { UNSUPPORTED, uidKeys, ownData, checkArray, checkBuffer, dateMilliseconds };
