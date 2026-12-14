import { types } from 'util';
import type { PlistValue } from './index';

type NativeAddon = {
  parseStreaming(buffer: Buffer): PlistValue | undefined;
  parseSmallBinary?(buffer: Buffer): PlistValue | undefined;
  encodeWrappedBase64?(buffer: Buffer, depth: number): string | undefined;
};

function loadAddon(): NativeAddon | undefined {
  try {
    return require(`./native/${process.platform}-${process.arch}.node`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_DLOPEN_FAILED') throw error;
    return undefined;
  }
}

export const addon = loadAddon();
const bufferBackingStore = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')!.get!;

export function tryParseNative(buffer: Buffer): PlistValue | undefined {
  if (addon && ArrayBuffer.isView(buffer) && Buffer.isBuffer(buffer)) {
    const first = buffer[0];
    const read = first === 60 ? addon.parseStreaming
      : first === 98 && buffer.length <= 2048 ? addon.parseSmallBinary : undefined;
    if (read && !Object.prototype.hasOwnProperty.call(buffer, 'buffer') && !types.isSharedArrayBuffer(bufferBackingStore.call(buffer))) {
      return read(buffer);
    }
  }
  return undefined;
}
